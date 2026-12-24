import * as THREE from 'three';
import { MapControls } from 'three/examples/jsm/controls/MapControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import type { ProjectData, District, BlockPosition, HypernovumSettings, WeatherData, ToneMappingChoice } from '../types';
import { statusColor } from '../types';
import { HighlightManager, type BuildingParts } from './HighlightManager';
import { EdgeManager } from './EdgeManager';
import { labelVisible, type LabelTier } from './visualState';
import { isSceneVisible } from '../interactions/visibility';
import type { GraphEdge, EdgeType } from '../types';
import { BuildingShader } from '../renderers/BuildingShader';
import { GeometryFactory } from '../renderers/GeometryFactory';
import { BuildingFactory } from '../renderers/BuildingFactory';
import { loftStackCached, loftTowerCached } from '../renderers/TowerLoft';
import { presetForProject } from '../renderers/TowerPresets';
import { RooftopFactory } from '../renderers/RooftopFactory';
import { createCityBuilding, createCityFoundation } from '../renderers/CityBuildings';
import { NeuralCore } from '../visuals/NeuralCore';
import { ArteryManager } from '../visuals/ArteryManager';
import { debugLog } from '../utils/log';
import { appendDiv, appendSpan, appendTooltipRow } from '../utils/dom';
import { agentStateLabel, orbVisualForState, stateTintsHost, type OrbVisual } from './agentOrbVisual';
import type { InteractionStore } from '../stores/interactionStore';
import { ud, projectOf, setUserData } from './sceneUserData';
import { computeCityFrame, shouldFrameOnBuild, type CityFrame } from './cameraFraming';
import { FrameStats, formatPerfSnapshot, type PerfSnapshot } from './frameStats';
import { fitShadowFrustum } from './shadowFit';
import { minFrameInterval, shouldRenderFrame } from './framePacing';
import { frameBoxInRect, type FramingBox, type ScreenRect } from './viewFraming';
import { markerScale } from './markerScale';
import { LABEL_PRIORITY, labelPriority, resolveLabelCollisions, type LabelBox } from './labelCollision';
import {
  AUTO_PROBE_MIN_SAMPLES,
  AUTO_PROBE_MS,
  AUTO_START_TIER,
  AdaptiveResolution,
  TIER_CONFIG,
  effectivePixelRatio,
  isQualitySetting,
  pickAutoTier,
  type QualitySetting,
  type QualityTier,
  type TierConfig,
} from './qualityTiers';
import {
  HORIZON_COLOR,
  VignetteShader,
  createContactShadowMesh,
  createGridMaterial,
  createHorizonBackground,
} from './atmosphere';

/**
 * Bloom pass that can run below the composer's resolution (GFX-009: the
 * Balanced tier blooms at half size). Only the internal blur targets shrink;
 * the result is still composited at full resolution.
 */
class ScaledBloomPass extends UnrealBloomPass {
  /** Fraction of the composer size the blur targets use. Read during super() too. */
  scale?: number;

  setSize(width: number, height: number): void {
    const s = this.scale ?? 1;
    super.setSize(Math.max(1, Math.round(width * s)), Math.max(1, Math.round(height * s)));
  }
}

/** Release the GPU resources a mesh or line owns. */
function disposeRenderable(obj: {
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
}): void {
  obj.geometry.dispose();
  if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose());
  else obj.material.dispose();
}

/**
 * A camera pose (CAM-001). Lets a host carry the user's view across a scene
 * rebuild that tears the SceneManager down — a settings change or a vault-mode
 * toggle reloads the whole view.
 */
export interface CameraState {
  position: { x: number; y: number; z: number };
  target: { x: number; y: number; z: number };
}

/** Options for {@link SceneManager.buildCity}. */
export interface BuildCityOptions {
  /**
   * Re-frame the camera on the new city even though it was already framed —
   * for when the city changed character (e.g. whole-vault fallback → projects).
   */
  refit?: boolean;
}

interface SceneManagerOptions {
  savedPositions?: BlockPosition[];
  onSaveLayout?: (positions: BlockPosition[]) => void;
  settings?: HypernovumSettings;
  /** Shared interaction state (selection/hover/move mode). Optional for API compat. */
  interactionStore?: InteractionStore;
  /**
   * Camera pose to restore on the first build instead of framing the whole
   * city (CAM-001). Omit for the default overview.
   */
  initialCamera?: CameraState | null;
  /**
   * Called when a graphics-tier change (the Auto probe settling on a lower
   * tier) needs geometry rebuilt, e.g. wide lines on/off. The host re-packs and
   * calls buildCity(); without it the change lands on the next natural rebuild.
   */
  onRequestRebuild?: () => void;
}

/**
 * Renderer configuration when the host passes no graphicsQuality setting —
 * exactly the pre-tier behaviour (device pixel ratio up to 2, full effects),
 * so hosts that don't opt in (Pro) are unaffected by GFX-009.
 */
const UNTIERED_CONFIG: TierConfig = {
  pixelRatioCap: 2,
  msaaSamples: 4,
  bloom: 'full',
  shadows: 'static',
  shadowMapSize: 2048,
  wideLines: true,
  reflections: true,
};

/**
 * A ground-level polyline — district outline, leader line, handle bracket. Wide
 * antialiased Line2 normally (GFX-004); a 1 px Line when wide lines are off.
 */
type GroundLine = THREE.Line | Line2;
/** A building's edge-glow outline: wide LineSegments2, or 1 px LineSegments. */
type EdgeLines = THREE.LineSegments | LineSegments2;

interface LabelInfo {
  project: ProjectData;
  buildingPos: THREE.Vector3;
  labelPos: THREE.Vector3;
  label: CSS2DObject;
  line?: THREE.Line;
}

/** District pads at rest; filters and move mode scale from these. */
const DISTRICT_OUTLINE_OPACITY = 0.25;
const DISTRICT_FILL_OPACITY = 0.05;

const FOG_DENSITY = 0.006;
/** Beyond this camera distance the fog thins out in step with the zoom. */
const FOG_FULL_DISTANCE = 90;

interface BlockData {
  category: string;
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  color: number;
  objects: THREE.Object3D[];  // All objects belonging to this block
  handle: THREE.Mesh;
  hitBox: THREE.Mesh;
  outline: GroundLine;
  fill: THREE.Mesh;
  label: CSS2DObject;
  leaderLine: GroundLine;
  dot: THREE.Mesh;
  pylons: THREE.Mesh[];       // Lit posts on the four corners
  handleBracket: GroundLine;
  projects: ProjectData[];
}

/** Display data for one agent orb (fleet presence). */
export interface AgentOrbInput {
  id: string;
  projectPath: string | null;
  name?: string;
  agentType?: string;
  state?: string;         // §10 state — drives orb visuals (AGT-005)
  action?: string | null;
  tool?: string | null;
  file?: string | null;
  lastPing?: number;
}

interface AgentOrbEntry {
  orb: THREE.Mesh;
  path: string;
  baseY: number;
  phase: number;
  hue: number;            // stable base hue for the agent id
  info: AgentOrbInput;    // latest presence data (tooltip + state visuals)
  visual: OrbVisual;      // resolved per-state visual (AGT-005)
  /** Clock time (s) the orb entered 'complete' — drives the 60s fade. */
  completeSince: number | null;
}

export class SceneManager {
  private static readonly CURSOR_CLASSES = [
    'hypernovum-cursor-pointer',
    'hypernovum-cursor-grab',
    'hypernovum-cursor-grabbing',
    'hypernovum-cursor-move',
  ] as const;
  private scene: THREE.Scene;
  // Definite assignment (GL-001): these are created once, in initCamera() /
  // initRenderer(). A field initializer here used to build a throwaway
  // WebGLRenderer — a whole extra WebGL context — on every view open.
  private camera!: THREE.PerspectiveCamera;
  private renderer!: THREE.WebGLRenderer;
  private labelRenderer!: CSS2DRenderer;
  private controls: MapControls;
  private container: HTMLElement;
  private animationId: number | null = null;
  private resizeObserver: ResizeObserver;
  private store: InteractionStore | null = null;
  private highlight!: HighlightManager;
  private parts: Map<string, BuildingParts> = new Map();
  private tooltip: CSS2DObject | null = null;
  private tooltipLeader: THREE.Group | null = null;
  private buildings: THREE.Mesh[] = [];
  private foundations: THREE.Mesh[] = [];
  private blockedEdgeGlows: EdgeLines[] = []; // pulsed in animate — no per-frame traverse
  private cameraGlide = 0; // id of the running camera move
  private roofBeacons: THREE.Mesh[] = []; // critical-priority warning lights, pulsed in animate
  private questMarkers: THREE.Mesh[] = []; // floating gems over projects with open questions
  private edges!: EdgeManager; // typed project-graph edge renderer (EDG-001)
  private questBursts: { mesh: THREE.Mesh; start: number }[] = []; // quest-resolved shockwaves
  private agentOrbs = new Map<string, AgentOrbEntry>(); // fleet presence
  private conflictRings = new Map<string, { mesh: THREE.Mesh; severity: 'high' | 'medium' }>(); // AGT-008
  private labels: LabelInfo[] = [];
  private raycaster = new THREE.Raycaster();
  private mouse = new THREE.Vector2();

  // Block dragging state
  private blocks: Map<string, BlockData> = new Map();
  private dragHandles: THREE.Mesh[] = [];
  private handleHitBoxes: THREE.Mesh[] = [];   // Larger invisible hitboxes for drag handles
  private foundationHitPads: THREE.Mesh[] = []; // Larger invisible hitboxes for foundation hover
  private isDragging = false;
  private draggedBlock: BlockData | null = null;
  private dragStartPoint = new THREE.Vector3();
  private groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private hoveredHandle: THREE.Mesh | null = null;
  private gridSize = 5; // Grid snap size
  private dragAccumulator = new THREE.Vector2(0, 0); // Accumulate small movements
  private cityBounds = { centerX: 0, centerZ: 0, radius: 50 }; // Pan boundary

  /**
   * Unobstructed part of the canvas (CSS px) the overview frames the city
   * into (HUD-001); null = the whole canvas, the 0.x framing.
   */
  private framingRect: ScreenRect | null = null;
  /** Where the last overview framing left the camera; tells "untouched" from "moved". */
  private overviewCamera: THREE.Vector3 | null = null;
  /** Modelled marker radii (VIS-001 scales them up at a distance). */
  private static readonly ORB_RADIUS = 0.26;
  private static readonly GEM_RADIUS = 0.35;

  /** Default overview direction: camera at 0.6 / 0.7 of the distance up / back. */
  private static readonly OVERVIEW_DIR = new THREE.Vector3(0, 0.6, 0.7).normalize();

  // Camera framing (CAM-001): frame the city once per view, not on every rebuild.
  private hasFramed = false;
  private lastProjectCount = 0;
  private initialCamera: CameraState | null = null;

  // Layout persistence
  private savedPositions: Map<string, { offsetX: number; offsetZ: number }> = new Map();
  private blockOffsets: Map<string, { offsetX: number; offsetZ: number }> = new Map();
  private onSaveLayout?: (positions: BlockPosition[]) => void;

  // Building move mode (entered via context menu — see enterBuildingMoveModeByPath)
  private movingBuilding: THREE.Mesh | null = null;
  private movingBuildingOriginalPos = new THREE.Vector3();
  private buildingDragStart = new THREE.Vector3();
  // Click events that end a drag must not select/deselect
  private dragEndAt = 0;

  // Animation timing
  private clock = new THREE.Clock();

  // Shader system
  private useShaders = false;
  private useBloom = false;
  private showLabels = true;          // INT-006 master label toggle
  private lastLabelTick = 0;          // throttle for the 4Hz label-visibility pass
  private useShadows = true;          // PERF-004 — gate the shadow map
  private buildingStyle: HypernovumSettings['buildingStyle'] = 'classic'; // BLD-004
  private useAtmosphere = false;
  private bloomIntensity = 0.8;
  private toneMapping: ToneMappingChoice = 'aces';
  private toneMappingExposure = 1.0;
  private buildingShader: BuildingShader;
  private shaderMaterials: Map<THREE.Mesh, THREE.ShaderMaterial> = new Map();
  private composer: EffectComposer | null = null;
  private bloomPass: ScaledBloomPass | null = null;
  /** MSAA samples for the composer's scene target (GFX-001); set by the tier. */
  private msaaSamples = 4;

  // Graphics quality tiers + adaptive resolution (GFX-009).
  private qualitySetting: QualitySetting | null = null;
  private tierConfig: TierConfig = UNTIERED_CONFIG;
  private tier: QualityTier | null = null;
  private autoProbe: { startAt: number; stats: FrameStats } | null = null;
  private autoProbeDone = false;
  private adaptive = new AdaptiveResolution();
  private lastCameraMoveAt = 0;
  private lastDevicePixelRatio = 1;
  private lastDprCheck = 0;
  /** Bloom pass resolution factor: 0.5 on the Balanced tier. */
  private bloomScale = 1;
  private onRequestRebuild?: () => void;

  // Idle/background frame pacing (GFX-008).
  private lastActivityAt = performance.now();
  private lastRenderAt = 0;
  /**
   * Luminance above which the bloom pass picks a pixel up (GFX-002). At 0.7
   * whole lit facades bloomed and washed out the building shading; at 1.0 only
   * true emitters — driven above 1.0 in the half-float target — glow.
   */
  private static readonly BLOOM_THRESHOLD = 1.0;
  /** Emissive multiplier for light sources when bloom is on (orbs, gems, beacons, rings). */
  private static readonly HDR_EMISSIVE = 2.0;
  /** Lit-window multiplier when bloom is on (building shader uEmissive). */
  private static readonly HDR_WINDOWS = 1.3;

  // Neural Core and Data Arteries
  private neuralCore: NeuralCore | null = null;
  private arteryManager: ArteryManager | null = null;
  private buildingPathMap: Map<string, THREE.Mesh> = new Map();
  // uPulse gently decays each frame so streaming glow releases when streams stop
  private static readonly PULSE_DECAY = 0.97;

  // Neural Core hit sphere for raycasting
  private coreHitSphere: THREE.Mesh | null = null;

  // Launch effect tracking
  private launchEffects: Map<THREE.Mesh, { startTime: number; duration: number }> = new Map();

  private removeWindowFocusListener: (() => void) | null = null;

  /** Gate for the requestAnimationFrame loop — see setRenderingEnabled. */
  private renderingEnabled = true;

  /**
   * Wide antialiased lines (GFX-004). WebGL ignores LineBasicMaterial.linewidth,
   * so every outline was 1 px and shimmered or vanished at distance.
   */
  private wideLines = true;
  /** Analytic environment reflections in the building shader (GFX-005). */
  private reflections = true;
  /** Tuned by eye: 1.0 washed shaded facades toward mint; 0.5 is a sheen. */
  private static readonly REFLECTION_STRENGTH = 0.5;
  /** One shared CSS-pixel resolution for every LineMaterial; onResize updates it. */
  private lineResolution = new THREE.Vector2(1, 1);
  private static readonly EDGE_WIDTH_PX = 1.5;
  private static readonly OUTLINE_WIDTH_PX = 2;

  /** Instanced contact-shadow decals, one per building (GFX-006); built in addGround. */
  private contactShadows: THREE.InstancedMesh | null = null;
  private contactShadowsDirty = false;

  /** Shadow-casting key light; its shadow camera is fitted to the city (GFX-007). */
  private keyLight!: THREE.DirectionalLight;
  /** Key-light direction (from target toward light) — unchanged since 0.1: (50, 100, 50). */
  private static readonly KEY_LIGHT_DIR = new THREE.Vector3(50, 100, 50).normalize();

  // Frame timing + the debug performance overlay ("measure first").
  private frameStats = new FrameStats(120);
  private cpuStats = new FrameStats(120);
  private lastFrameAt = 0;
  private perfOverlay: HTMLDivElement | null = null;
  private lastPerfPaint = 0;
  /** Graphics tier name shown in the overlay, when the host uses tiers. */
  private tierLabel: string | null = null;

  /**
   * True when the OS asks for reduced motion. Damps the continuous idle motion
   * (core rotation, glow breathing, orb orbits) — the CSS media query only covered
   * CSS animations, never the WebGL scene.
   */
  private reducedMotion = false;

  constructor(container: HTMLElement, options?: SceneManagerOptions) {
    this.container = container;
    this.scene = new THREE.Scene();
    this.buildingShader = new BuildingShader();

    // Load saved positions
    if (options?.savedPositions) {
      for (const pos of options.savedPositions) {
        this.savedPositions.set(pos.category, { offsetX: pos.offsetX, offsetZ: pos.offsetZ });
      }
    }
    this.onSaveLayout = options?.onSaveLayout;
    this.store = options?.interactionStore ?? null;
    this.initialCamera = options?.initialCamera ?? null;
    this.onRequestRebuild = options?.onRequestRebuild;
    this.highlight = new HighlightManager(this.parts, this.store, {
      bloom: options?.settings?.enableBloom ?? false,
    });
    this.edges = new EdgeManager(
      this.scene,
      this.buildingPathMap,
      () => (this.neuralCore ? this.neuralCore.position.clone() : null),
    );

    // Load visual effect settings
    if (options?.settings) {
      this.useShaders = options.settings.enableShaders;
      this.useBloom = options.settings.enableBloom;
      this.useAtmosphere = options.settings.enableAtmosphere;
      this.bloomIntensity = options.settings.bloomIntensity;
      this.showLabels = options.settings.showLabels;
      this.useShadows = options.settings.enableShadows;
      this.buildingStyle = options.settings.buildingStyle;
      if (isQualitySetting(options.settings.graphicsQuality)) this.qualitySetting = options.settings.graphicsQuality;
      if (options.settings.toneMapping === 'agx') this.toneMapping = 'agx';
      const exposure = options.settings.toneMappingExposure;
      if (typeof exposure === 'number' && Number.isFinite(exposure) && exposure > 0) this.toneMappingExposure = exposure;
    }

    // Honour the OS reduced-motion preference for the WebGL scene too — the
    // stylesheet's media query only ever covered CSS animations.
    try {
      this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      this.reducedMotion = false;
    }

    // Tier (GFX-009): an explicit tier applies from the first frame; Auto
    // starts on High and probes after the first build.
    if (this.qualitySetting) {
      this.tier = this.qualitySetting === 'auto' ? AUTO_START_TIER : this.qualitySetting;
      this.tierConfig = TIER_CONFIG[this.tier];
    }
    this.msaaSamples = this.tierConfig.msaaSamples;
    this.wideLines = this.tierConfig.wideLines;
    this.reflections = this.tierConfig.reflections;
    this.bloomScale = this.tierConfig.bloom === 'half' ? 0.5 : 1;
    this.updateTierLabel();

    this.initScene();
    this.initCamera();
    this.initRenderer();
    this.controls = this.initControls();
    this.initLights();

    // Test shader compilation if shaders are enabled
    if (this.useShaders) {
      BuildingShader.testCompilation(this.renderer);
    }

    // Initialize bloom composer if enabled
    if (this.useBloom) {
      this.initComposer();
    }

    // Initialize Neural Core and Artery Manager
    this.neuralCore = new NeuralCore({ position: new THREE.Vector3(0, 25, 0) });
    this.scene.add(this.neuralCore);
    this.arteryManager = new ArteryManager({ scene: this.scene });

    // Invisible hit sphere for Neural Core raycasting (direct scene child)
    const hitGeo = new THREE.SphereGeometry(5, 8, 8);
    const hitMat = new THREE.MeshBasicMaterial({ opacity: 0, transparent: true });
    this.coreHitSphere = new THREE.Mesh(hitGeo, hitMat);
    this.coreHitSphere.position.copy(this.neuralCore.position);
    setUserData(this.coreHitSphere, { isNeuralCore: true });
    this.scene.add(this.coreHitSphere);

    this.container.addEventListener('mousemove', (e) => this.onMouseMove(e));
    this.container.addEventListener('mousedown', (e) => this.onMouseDown(e));
    this.container.addEventListener('mouseup', (e) => this.onMouseUp(e));
    // Any input on the city restores full frame rate (GFX-008).
    const markActive = () => { this.lastActivityAt = performance.now(); };
    for (const type of ['pointermove', 'pointerdown', 'wheel', 'keydown'] as const) {
      this.container.addEventListener(type, markActive, { passive: true });
    }
    const win = this.container.ownerDocument.defaultView ?? window;
    win.addEventListener('focus', markActive);
    this.removeWindowFocusListener = () => win.removeEventListener('focus', markActive);
    this.resizeObserver = new ResizeObserver(() => this.onResize());
    this.resizeObserver.observe(container);

    this.animate();
  }

  private initScene(): void {
    // Horizon glow instead of a flat colour (GFX-006) when atmosphere is on;
    // fog fades distant buildings into that glow rather than into a void.
    // Atmosphere off (performance mode) keeps the flat 0.x backdrop.
    this.scene.background = this.useAtmosphere ? createHorizonBackground() : new THREE.Color(0x0c0c18);

    // Add atmospheric fog for depth effect
    if (this.useAtmosphere) {
      this.scene.fog = new THREE.FogExp2(HORIZON_COLOR, FOG_DENSITY);
    }
  }

  private initCamera(): void {
    const aspect = this.container.clientWidth / this.container.clientHeight;
    this.camera = new THREE.PerspectiveCamera(50, aspect, 0.1, 1000);
    this.camera.position.set(40, 80, 100);
    this.camera.lookAt(40, 0, 30);
  }

  /**
   * True when WebGL is actually usable. Checked before constructing the scene so
   * the plugin can show an explanation instead of a black rectangle when hardware
   * acceleration is off or the GPU is blocklisted.
   */
  static isWebGLAvailable(): boolean {
    try {
      const canvas = document.createElement('canvas');
      if (!window.WebGLRenderingContext) return false;
      const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
      if (!gl) return false;
      // Release the probe now instead of whenever GC gets to it (GL-001):
      // Chromium caps live contexts per page and evicts the oldest past it.
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return true;
    } catch {
      return false;
    }
  }

  private initRenderer(): void {
    // With bloom the scene is drawn into the composer's multisampled target and
    // the canvas only receives the final full-screen pass, so canvas MSAA would
    // be pure cost (GFX-001). Without bloom the canvas is the scene target.
    this.renderer = new THREE.WebGLRenderer({ antialias: !this.useBloom, alpha: true });
    this.lastDevicePixelRatio = window.devicePixelRatio;
    this.renderer.setPixelRatio(effectivePixelRatio(window.devicePixelRatio, this.tierConfig.pixelRatioCap));
    this.renderer.setSize(this.container.clientWidth, this.container.clientHeight);
    this.lineResolution.set(this.container.clientWidth, this.container.clientHeight);
    // Honor the enableShadows setting (PERF-004). With the shadow map off the
    // per-mesh cast/receive flags are inert, so gating here is sufficient.
    this.renderer.shadowMap.enabled = this.shadowsActive();
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // The city is static between rebuilds, so the shadow map is rendered on
    // demand (GFX-007) instead of re-drawing every caster every frame. Anything
    // that moves a caster calls invalidateShadows().
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.needsUpdate = true;
    // GFX-003: ACES vs AgX was A/B tested on the showcase vault; ACES keeps
    // neon saturated (AgX made red pink and greens pastel). Overridable.
    this.renderer.toneMapping = this.toneMapping === 'agx' ? THREE.AgXToneMapping : THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = this.toneMappingExposure;
    // Count draw calls across a whole frame — every composer pass, the shadow
    // pass — instead of only the last render() call. Reset in animate().
    this.renderer.info.autoReset = false;
    this.container.appendChild(this.renderer.domElement);

    this.labelRenderer = new CSS2DRenderer();
    this.labelRenderer.setSize(this.container.clientWidth, this.container.clientHeight);
    this.labelRenderer.domElement.classList.add('hypernovum-label-renderer');
    this.container.appendChild(this.labelRenderer.domElement);
  }

  /** Apply one of the interaction cursors through theme-overridable CSS classes. */
  private setCursor(cursor: 'default' | 'pointer' | 'grab' | 'grabbing' | 'move'): void {
    this.container.classList.remove(...SceneManager.CURSOR_CLASSES);
    if (cursor !== 'default') this.container.classList.add(`hypernovum-cursor-${cursor}`);
  }

  private initControls(): MapControls {
    const controls = new MapControls(this.camera, this.renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.05;
    controls.screenSpacePanning = false;
    controls.enableRotate = false;
    controls.minDistance = 20;
    controls.maxDistance = 300;
    controls.addEventListener('start', () => { this.cameraGlide++; });
    controls.minPolarAngle = Math.PI / 5;
    controls.maxPolarAngle = Math.PI / 2.3;
    controls.mouseButtons = {
      LEFT: null,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.PAN,
    };
    controls.addEventListener('change', () => { this.lastCameraMoveAt = performance.now(); });
    return controls;
  }

  private initLights(): void {
    const ambient = new THREE.AmbientLight(0x404060, 0.6);
    this.scene.add(ambient);

    const directional = new THREE.DirectionalLight(0xffffff, 0.9);
    directional.position.copy(SceneManager.KEY_LIGHT_DIR).multiplyScalar(150);
    directional.castShadow = true;
    directional.shadow.mapSize.width = this.tierConfig.shadowMapSize;
    directional.shadow.mapSize.height = this.tierConfig.shadowMapSize;
    directional.shadow.camera.near = 10;
    directional.shadow.camera.far = 300;
    directional.shadow.camera.left = -150;
    directional.shadow.camera.right = 150;
    directional.shadow.camera.top = 150;
    directional.shadow.camera.bottom = -150;
    this.scene.add(directional);
    this.scene.add(directional.target);
    this.keyLight = directional;

    const fill = new THREE.DirectionalLight(0x6688cc, 0.3);
    fill.position.set(-40, 60, -40);
    this.scene.add(fill);

    const hemisphere = new THREE.HemisphereLight(0x8090a0, 0x101018, 0.5);
    this.scene.add(hemisphere);
  }

  private initComposer(): void {
    try {
      const width = this.container.clientWidth;
      const height = this.container.clientHeight;

      // GFX-001: the renderer's `antialias` only covers the default
      // framebuffer, and with bloom on the scene renders into the composer's
      // targets, which had no MSAA — every edge, arc and tower aliased (hidden
      // at 2x device scale, plain at 1x). The scene target is now multisampled.
      // Half-float keeps HDR emitters above 1.0 intact for the bloom threshold.
      const caps = this.renderer.capabilities;
      const samples = caps.isWebGL2 ? Math.min(this.msaaSamples, caps.maxSamples) : 0;
      const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples });
      this.composer = new EffectComposer(this.renderer, target);
      // The composer clones `target` as its ping-pong partner. Only the buffer
      // RenderPass draws into needs MSAA — render() pins RenderPass to
      // renderTarget2 every frame — so the partner stays single-sampled (it is
      // never even allocated unless a pass swaps buffers).
      this.composer.renderTarget1.samples = 0;

      const renderPass = new RenderPass(this.scene, this.camera);
      this.composer.addPass(renderPass);

      this.bloomPass = new ScaledBloomPass(
        new THREE.Vector2(width, height),
        this.bloomIntensity,  // strength
        0.4,                   // radius
        SceneManager.BLOOM_THRESHOLD,
      );
      this.bloomPass.scale = this.bloomScale; // half-size blur on Balanced (GFX-009)
      this.composer.addPass(this.bloomPass);

      // Gentle vignette (GFX-006), in linear space before tone mapping.
      this.composer.addPass(new ShaderPass(VignetteShader));

      const outputPass = new OutputPass();
      this.composer.addPass(outputPass);
      if (samples > 0) {
        // Last pass draws to screen; swapping after it only made the next
        // frame's RenderPass land in the single-sampled buffer.
        outputPass.needsSwap = false;
      } else {
        // WebGL1 has no multisampled render targets: fall back to SMAA, which
        // reads OutputPass's (swapped) result.
        this.composer.addPass(new SMAAPass(width, height));
      }

      // Normalise sizes now that the passes exist (a custom target makes the
      // composer start from the target's 1x1 size).
      this.composer.setPixelRatio(this.renderer.getPixelRatio());
      this.composer.setSize(width, height);

      debugLog('Bloom post-processing initialized', { samples });
    } catch (e) {
      debugLog('Failed to initialize bloom:', e);
      this.composer = null;
      this.bloomPass = null;
    }
  }

  /**
   * Multiplier for light-source emissives (GFX-002): with a bloom pass they are
   * pushed above 1.0 so they clear the threshold; without one there is nothing
   * to gain and the canvas would just clip them.
   */
  private hdrScale(): number {
    return this.bloomActive() ? SceneManager.HDR_EMISSIVE : 1;
  }

  /** Bloom runs: the user enabled it and the tier allows it (GFX-009). */
  private bloomActive(): boolean {
    return this.bloomPass !== null && this.tierConfig.bloom !== 'off';
  }

  /** Shadow map runs: the user enabled it and the tier allows it (GFX-009). */
  private shadowsActive(): boolean {
    return this.useShadows && this.tierConfig.shadows !== 'off';
  }

  /** Render one frame through the composer (or straight to screen without bloom). */
  private renderFrame(): void {
    if (this.composer && this.bloomActive()) {
      // Pin RenderPass to the multisampled target (see initComposer): a host
      // can insert passes that swap buffers an odd number of times per frame.
      this.composer.readBuffer = this.composer.renderTarget2;
      this.composer.writeBuffer = this.composer.renderTarget1;
      this.composer.render();
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  buildCity(projects: ProjectData[], districts: Map<string, District>, options?: BuildCityOptions): void {
    // Capture streaming state before clearing (clearCity destroys buildingPathMap)
    const wasStreaming = this.arteryManager?.getIsStreaming() ?? false;
    const streamingPath = this.arteryManager?.getStreamingPath() ?? null;

    this.clearCity();
    this.blockOffsets.clear();

    // Center the layout on origin (0, 0)
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of projects) {
      if (!p.position) continue;
      minX = Math.min(minX, p.position.x);
      maxX = Math.max(maxX, p.position.x);
      minZ = Math.min(minZ, p.position.z);
      maxZ = Math.max(maxZ, p.position.z);
    }
    if (minX !== Infinity) {
      const offsetX = (minX + maxX) / 2;
      const offsetZ = (minZ + maxZ) / 2;
      for (const p of projects) {
        if (p.position) {
          p.position.x -= offsetX;
          p.position.z -= offsetZ;
        }
      }
      for (const district of districts.values()) {
        district.bounds.x -= offsetX;
        district.bounds.z -= offsetZ;
      }
    }

    this.addGround(projects);
    this.addBlockOutlines(districts);

    for (const project of projects) {
      if (!project.position || !project.dimensions) continue;
      this.createBuilding(project);
      // Associate project with its block
      const block = this.blocks.get(project.category);
      if (block) {
        block.projects.push(project);
      }
    }

    this.centerSingleBuildings();
    this.createSmartLabels(projects);

    // Fresh build starts from status colors — the view re-applies lens
    // colors/weather after every rebuild when a data layer is active.
    this.highlight.setLensColors(null);
    this.highlight.refreshAll();

    // Apply saved positions after initial layout
    this.applySavedPositions();

    // Static shadow map (GFX-007): fit to the final layout and render it once.
    this.fitShadowCamera();

    // Position Neural Core at city center
    this.positionNeuralCore(projects);

    this.frameAfterBuild(projects, options?.refit === true);

    // Re-establish streaming if it was active before rebuild
    if (wasStreaming && streamingPath) {
      this.arteryManager?.stopStream();
      this.startStreaming(streamingPath);
    }

    this.warmUpShaders();
  }

  /**
   * GFX-011: start compiling every material program the new city needs right
   * away. With KHR_parallel_shader_compile (see BuildingShader.testCompilation)
   * the driver links them off the main thread while the next frame is still
   * being scheduled, instead of the first frames that draw them stalling on a
   * synchronous compile. Programs are cached, so later rebuilds are no-ops.
   */
  private warmUpShaders(): void {
    try {
      // Not compileAsync(): it does the same, then polls the materials on a timer
      // and throws once a rebuild or a closed view has disposed them.
      this.renderer.compile(this.scene, this.camera);
    } catch {
      // compile() threw (lost context); rendering handles it.
    }
  }

  private applySavedPositions(): void {
    for (const [category, offset] of this.savedPositions) {
      // Safety check - don't apply extreme offsets
      const maxOffset = 500;
      if (Math.abs(offset.offsetX) > maxOffset || Math.abs(offset.offsetZ) > maxOffset) {
        debugLog(`Skipping extreme offset for ${category}:`, offset);
        continue;
      }
      if (offset.offsetX !== 0 || offset.offsetZ !== 0) {
        this.moveBlock(category, offset.offsetX, offset.offsetZ);
        this.blockOffsets.set(category, { ...offset });
      }
    }
  }

  triggerSave(): void {
    if (!this.onSaveLayout) return;

    const positions: BlockPosition[] = [];
    for (const category of this.blocks.keys()) {
      const offset = this.blockOffsets.get(category) || { offsetX: 0, offsetZ: 0 };
      positions.push({
        category,
        offsetX: offset.offsetX,
        offsetZ: offset.offsetZ,
      });
    }
    this.onSaveLayout(positions);
  }

  private clearCity(): void {
    const toRemove: THREE.Object3D[] = [];
    this.scene.traverse((obj) => {
      if (ud(obj).isBuilding || ud(obj).isDistrict ||
        ud(obj).isRoad || ud(obj).isLabel || ud(obj).isGround ||
        ud(obj).isFoundation || ud(obj).isDragHandle) {
        toRemove.push(obj);
      }
    });
    // Dispose the object AND all its descendants — building children (orbs, roof
    // details, beacons, quest gems) and the grid group's Line children would
    // otherwise leak their GPU geometry/material on every rebuild.
    const disposeTree = (root: THREE.Object3D) => {
      root.traverse((child) => {
        const m = child as THREE.Mesh | THREE.Line | THREE.LineSegments;
        if (m.geometry) m.geometry.dispose();
        const mat = (m as THREE.Mesh).material;
        if (Array.isArray(mat)) mat.forEach((x) => x.dispose());
        else if (mat) mat.dispose();
      });
    };
    toRemove.forEach((obj) => {
      disposeTree(obj);
      this.scene.remove(obj);
    });
    // Quest-burst rings are scene-level and untagged — dispose them explicitly so
    // a rebuild mid-animation doesn't strand a frozen ring.
    for (const burst of this.questBursts) {
      disposeTree(burst.mesh);
      this.scene.remove(burst.mesh);
    }
    this.buildings = [];
    this.foundations = [];
    this.blockedEdgeGlows = [];
    this.roofBeacons = [];
    this.questMarkers = [];
    this.clearLinkArcs();
    this.questBursts = [];
    this.agentOrbs.clear(); // orb meshes disposed via their parent building above
    this.clearConflictRings();
    this.labels = [];
    this.blocks.clear();
    this.dragHandles = [];
    this.handleHitBoxes = [];
    this.foundationHitPads = [];
    this.contactShadows = null;
    this.shaderMaterials.clear();
    this.buildingPathMap.clear();
    this.parts.clear();
  }

  private addGround(projects: ProjectData[]): void {
    if (projects.length === 0) return;

    let maxExtent = 0;
    for (const p of projects) {
      if (p.position) {
        maxExtent = Math.max(maxExtent, Math.abs(p.position.x) + 20, Math.abs(p.position.z) + 20);
      }
    }

    const radius = Math.max(maxExtent, 50);
    // Circular ground plane centered at origin
    // With atmosphere on, the ground runs far past the grid so fog carries its
    // edge into the horizon glow; a disc edge against the glow read as a planet.
    const groundRadius = this.useAtmosphere ? Math.max(radius * 4, 400) : radius;
    const groundGeo = new THREE.CircleGeometry(groundRadius, 64);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0x0a0a14,
      roughness: 0.95,
      metalness: 0.05,
    });
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.set(0, -0.1, 0);
    ground.receiveShadow = true;
    setUserData(ground, { isGround: true });
    this.scene.add(ground);

    // Grid (GFX-006): one plane with a procedural, fwidth-antialiased grid that
    // fades out where cells get too small to resolve, instead of 1 px line
    // segments that moired at the default angle. Same colours, spacing and
    // radial fade into the dark as the line grid it replaces.
    const gridGeo = new THREE.CircleGeometry(radius, 96);
    gridGeo.rotateX(-Math.PI / 2);
    const grid = new THREE.Mesh(gridGeo, createGridMaterial({
      color: this.useAtmosphere ? 0x00ffff : 0x1a1a2e,
      opacity: this.useAtmosphere ? 0.17 : 1.0,
      spacing: 5,
      origin: -radius,
      fadeStart: radius * 0.52,
      radius,
    }));
    grid.position.set(0, 0.01, 0);
    setUserData(grid, { isGround: true });
    this.scene.add(grid);

    // Contact shadows (GFX-006): created here so a host that replaces the
    // ground (Pro's floating islands) gets none. Synced after layout moves.
    this.contactShadows = createContactShadowMesh(projects.length);
    setUserData(this.contactShadows, { isGround: true });
    this.scene.add(this.contactShadows);
    this.contactShadowsDirty = true;
  }

  /** Place one soft dark decal under every visible building (GFX-006). */
  private syncContactShadows(): void {
    this.contactShadowsDirty = false;
    const mesh = this.contactShadows;
    if (!mesh) return;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const pos = new THREE.Vector3();
    const scale = new THREE.Vector3();
    let i = 0;
    for (const entry of this.parts.values()) {
      if (i >= mesh.instanceMatrix.count) break;
      const dims = entry.project.dimensions;
      const size = entry.building.visible && dims ? Math.max(dims.width, dims.depth) * 2.6 + 2 : 0;
      pos.set(entry.building.position.x, 0.02, entry.building.position.z);
      scale.set(size, 1, size);
      mesh.setMatrixAt(i++, m.compose(pos, q, scale));
    }
    mesh.count = i;
    mesh.instanceMatrix.needsUpdate = true;
  }

  private addBlockOutlines(districts: Map<string, District>): void {
    // Get category bounds and projects for outline placement
    const categoryBounds = new Map<string, { minX: number; maxX: number; minZ: number; maxZ: number }>();
    const categoryProjects = new Map<string, ProjectData[]>();

    for (const district of districts.values()) {
      const cat = district.category;
      const b = district.bounds;
      if (!categoryBounds.has(cat)) {
        categoryBounds.set(cat, { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity });
        categoryProjects.set(cat, []);
      }
      const cb = categoryBounds.get(cat)!;
      cb.minX = Math.min(cb.minX, b.x);
      cb.maxX = Math.max(cb.maxX, b.x + b.width);
      cb.minZ = Math.min(cb.minZ, b.z);
      cb.maxZ = Math.max(cb.maxZ, b.z + b.depth);
    }

    // Category-specific colors for outlines
    const categoryColors: Record<string, number> = {
      'web-apps': 0x00cccc,
      'visualization': 0xcc66ff,
      'infrastructure': 0xff9933,
      'trading': 0xff3366,
      'obsidian-plugins': 0x66ff66,
      'content': 0xffcc00,
      'desktop-apps': 0x00aaff,
      'research': 0xff66cc,
      'animation': 0xff8844,
      'art': 0xff00ff,
      'AI/ML': 0x66ffcc,
    };

    const padding = 3; // Padding around buildings

    // Generate a consistent color for unknown categories via string hash
    const hashColor = (str: string): number => {
      let h = 0;
      for (let i = 0; i < str.length; i++) h = ((h << 5) - h + str.charCodeAt(i)) | 0;
      const hue = ((h % 360) + 360) % 360;
      // Convert HSL(hue, 90%, 60%) to RGB hex
      const s = 0.9, l = 0.6;
      const c = (1 - Math.abs(2 * l - 1)) * s;
      const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
      const m = l - c / 2;
      let r: number, g: number, b: number;
      if (hue < 60) { r = c; g = x; b = 0; }
      else if (hue < 120) { r = x; g = c; b = 0; }
      else if (hue < 180) { r = 0; g = c; b = x; }
      else if (hue < 240) { r = 0; g = x; b = c; }
      else if (hue < 300) { r = x; g = 0; b = c; }
      else { r = c; g = 0; b = x; }
      return (Math.round((r + m) * 255) << 16) | (Math.round((g + m) * 255) << 8) | Math.round((b + m) * 255);
    };

    for (const [category, bounds] of categoryBounds) {
      const color = categoryColors[category] ?? hashColor(category);
      const blockObjects: THREE.Object3D[] = [];

      // Create planar rectangular outline on the ground
      const outlinePoints = [
        new THREE.Vector3(bounds.minX - padding, 0.05, bounds.minZ - padding),
        new THREE.Vector3(bounds.maxX + padding, 0.05, bounds.minZ - padding),
        new THREE.Vector3(bounds.maxX + padding, 0.05, bounds.maxZ + padding),
        new THREE.Vector3(bounds.minX - padding, 0.05, bounds.maxZ + padding),
        new THREE.Vector3(bounds.minX - padding, 0.05, bounds.minZ - padding), // Close the loop
      ];

      const outline = this.makeGroundLine(outlinePoints, color, DISTRICT_OUTLINE_OPACITY);
      setUserData(outline, { isDistrict: true, category });
      this.scene.add(outline);
      blockObjects.push(outline);

      // Add subtle fill inside the outline
      const fillGeo = new THREE.PlaneGeometry(
        bounds.maxX - bounds.minX + padding * 2,
        bounds.maxZ - bounds.minZ + padding * 2
      );
      const fillMat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: DISTRICT_FILL_OPACITY,
        side: THREE.DoubleSide,
      });
      const fill = new THREE.Mesh(fillGeo, fillMat);
      fill.rotation.x = -Math.PI / 2;
      fill.position.set(
        (bounds.minX + bounds.maxX) / 2,
        0.03,
        (bounds.minZ + bounds.maxZ) / 2
      );
      setUserData(fill, { isDistrict: true, category });
      this.scene.add(fill);
      blockObjects.push(fill);

      // Category label positioned to the left of the outline with leader line
      const labelX = bounds.minX - padding - 6;
      const labelZ = (bounds.minZ + bounds.maxZ) / 2;
      const labelY = 1.5;

      const labelDiv = document.createElement('div');
      labelDiv.className = 'hypernovum-category-label';
      labelDiv.textContent = category.toUpperCase();
      labelDiv.style.setProperty('--hypernovum-category-color', `#${color.toString(16).padStart(6, '0')}`);
      const label = new CSS2DObject(labelDiv);
      label.position.set(labelX, labelY, labelZ);
      setUserData(label, { isLabel: true, category });
      this.scene.add(label);
      blockObjects.push(label);

      // Leader line: horizontal from label, then diagonal down to outline
      const horizontalEnd = labelX + 3;
      const leaderPoints = [
        new THREE.Vector3(labelX + 1.5, labelY - 0.5, labelZ),
        new THREE.Vector3(horizontalEnd, labelY - 0.5, labelZ),
        new THREE.Vector3(bounds.minX - padding, 0.1, labelZ),
      ];
      const leaderLine = this.makeGroundLine(leaderPoints, color, 0.2);
      setUserData(leaderLine, { isDistrict: true, category });
      this.scene.add(leaderLine);
      blockObjects.push(leaderLine);

      // Endpoint dot at the outline
      const dotGeo = new THREE.CircleGeometry(0.4, 16);
      const dotMat = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, transparent: true, opacity: 0.25 });
      const dot = new THREE.Mesh(dotGeo, dotMat);
      dot.rotation.x = -Math.PI / 2;
      dot.position.set(bounds.minX - padding, 0.08, labelZ);
      setUserData(dot, { isDistrict: true, category });
      this.scene.add(dot);
      blockObjects.push(dot);

      const pylons = Array.from({ length: 4 }, () => {
        const pylon = new THREE.Mesh(
          new THREE.BoxGeometry(0.22, 1.5, 0.22).translate(0, 0.75, 0),
          new THREE.MeshStandardMaterial({ color: 0x1a2036, emissive: color, emissiveIntensity: 0.7, roughness: 0.5, metalness: 0.6 }),
        );
        setUserData(pylon, { isDistrict: true, category });
        this.scene.add(pylon);
        blockObjects.push(pylon);
        return pylon;
      });
      this.placePylons(pylons, bounds, padding);

      // Flat drag handle at top-right corner of outline
      const handleArmLen = 2.5;
      const handleX = bounds.maxX + padding;
      const handleZ = bounds.minZ - padding;

      // Flat L-bracket line on the ground
      const bracketPts = [
        new THREE.Vector3(handleX - handleArmLen, 0.06, handleZ),
        new THREE.Vector3(handleX, 0.06, handleZ),
        new THREE.Vector3(handleX, 0.06, handleZ + handleArmLen),
      ];
      const handleBracket = this.makeGroundLine(bracketPts, 0xffffff, 0.35);
      setUserData(handleBracket, { isDragHandle: true, category });
      this.scene.add(handleBracket);
      blockObjects.push(handleBracket);

      // Small flat square at the corner for visual focus + emissive animation
      const handleGeo = new THREE.PlaneGeometry(1.6, 1.6);
      const handleMat = new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.15,
        transparent: true,
        opacity: 0.3,
        roughness: 0.4,
        metalness: 0.6,
        side: THREE.DoubleSide,
      });
      const handle = new THREE.Mesh(handleGeo, handleMat);
      handle.rotation.x = -Math.PI / 2;
      handle.position.set(handleX, 0.07, handleZ);
      setUserData(handle, { isDragHandle: true, category });
      this.scene.add(handle);
      this.dragHandles.push(handle);
      blockObjects.push(handle);

      // Invisible grab hitbox for the handle. Kept modest so it doesn't sprawl
      // over neighbouring buildings; building hover still wins by depth (see
      // onMouseMove) so this only needs to catch the corner itself.
      const hitBoxGeo = new THREE.BoxGeometry(4.0, 5.0, 4.0);
      const hitBoxMat = new THREE.MeshBasicMaterial({ visible: false });
      const hitBox = new THREE.Mesh(hitBoxGeo, hitBoxMat);
      hitBox.position.set(handleX, 2.5, handleZ);
      setUserData(hitBox, { isDragHandle: true, category, visualHandle: handle });
      this.scene.add(hitBox);
      this.handleHitBoxes.push(hitBox);
      blockObjects.push(hitBox);

      // Store block data with named refs for recalcBlockBounds
      this.blocks.set(category, {
        category,
        bounds: { ...bounds },
        color,
        objects: blockObjects,
        handle,
        hitBox,
        outline,
        fill,
        label,
        leaderLine,
        dot,
        pylons,
        handleBracket,
        projects: categoryProjects.get(category) || [],
      });
    }
  }

  private centerSingleBuildings(): void {
    for (const [category, block] of this.blocks) {
      const catBuildings = this.buildings.filter(
        b => projectOf(b)?.category === category
      );
      if (catBuildings.length !== 1) continue;
      const building = catBuildings[0];
      const project = projectOf(building);
      if (!project?.position || !project?.dimensions) continue;
      const zoneCenterX = (block.bounds.minX + block.bounds.maxX) / 2;
      const zoneCenterZ = (block.bounds.minZ + block.bounds.maxZ) / 2;
      const deltaX = zoneCenterX - project.position.x;
      const deltaZ = zoneCenterZ - project.position.z;
      if (Math.abs(deltaX) < 0.1 && Math.abs(deltaZ) < 0.1) continue;
      this.moveSingleBuilding(building, deltaX, deltaZ);
    }
  }

  /**
   * Footprint a building is drawn with. The layout hands out 2 to 4 units on a
   * 7 unit pitch; neon buildings use more of it so small projects are not sticks.
   */
  private plotSize(project: ProjectData): { width: number; depth: number } {
    const { width, depth } = project.dimensions!;
    if (this.buildingStyle !== 'neon') return { width, depth };
    return { width: 1.8 + width * 0.7, depth: 1.8 + depth * 0.7 };
  }

  private createBuilding(project: ProjectData): void {
    const { height } = project.dimensions!;
    const { width, depth } = this.plotSize(project);
    const { x, z } = project.position!;
    const baseColor = this.getStatusColor(project.status);

    // Foundation plinth (shows stack on hover) — shape varies by category via BuildingFactory
    const foundationHeight = 0.8;
    const foundationGeo = this.buildingStyle === 'neon'
      ? createCityFoundation(width, depth, foundationHeight)
      : BuildingFactory.createFoundation(project, foundationHeight);
    // Foundation base color with subtle status tint
    const foundationBaseColor = new THREE.Color(0x2a2a3a);
    const statusTint = baseColor.clone().multiplyScalar(0.15);
    foundationBaseColor.add(statusTint);

    const foundationMat = new THREE.MeshStandardMaterial({
      color: foundationBaseColor,
      roughness: 0.7,
      metalness: 0.4,
    });
    const foundation = new THREE.Mesh(foundationGeo, foundationMat);
    foundation.position.set(x, 0, z);
    foundation.receiveShadow = true;
    setUserData(foundation, { isFoundation: true, project });
    this.scene.add(foundation);
    this.foundations.push(foundation);

    // Invisible larger hit pad for easier tech stack hover detection
    // For hit pad we can still use a simple box for coverage, even if foundation is hex
    const hitPadExtra = 1.8;
    const hitPadGeo = new THREE.BoxGeometry(
      width + 0.4 + hitPadExtra * 2,
      foundationHeight + 0.4,
      depth + 0.4 + hitPadExtra * 2
    );
    const hitPadMat = new THREE.MeshBasicMaterial({ visible: false });
    const hitPad = new THREE.Mesh(hitPadGeo, hitPadMat);
    hitPad.position.set(x, foundationHeight / 2, z);
    setUserData(hitPad, { isFoundation: true, project, visualFoundation: foundation });
    this.scene.add(hitPad);
    this.foundationHitPads.push(hitPad);

    // Foundation edge outline - tinted by status color
    const foundationEdges = new THREE.EdgesGeometry(foundationGeo);
    const edgeColorBase = new THREE.Color(0x5a5a7a);
    const edgeTint = baseColor.clone().multiplyScalar(0.3);
    edgeColorBase.add(edgeTint);
    const foundationLineMat = new THREE.LineBasicMaterial({
      color: edgeColorBase,
      transparent: true,
      opacity: 0.65,
    });
    const foundationWireframe = new THREE.LineSegments(foundationEdges, foundationLineMat);
    foundationWireframe.position.copy(foundation.position);
    setUserData(foundationWireframe, { isFoundation: true, project });
    this.scene.add(foundationWireframe);

    // Building silhouette: category-specific parametric shape where one is
    // mapped, status/height-based BuildingFactory shape otherwise
    const build = this.buildBuildingGeometry(project);
    const geometry = build.geometry;

    // Try shader material if enabled, fallback to standard material
    let material: THREE.Material;
    let isShaderMaterial = false;

    if (this.useShaders && BuildingShader.isAvailable()) {
      const shaderMat = this.buildingShader.createMaterial(project, {
        floors: build.floors,
        diagrid: build.diagrid,
        sides: build.sides,
        emissive: this.hdrScale() > 1 ? SceneManager.HDR_WINDOWS : 1,
        reflect: this.reflections ? SceneManager.REFLECTION_STRENGTH : 0,
        accent: build.city && (this.blocks.get(project.category)?.color ?? 0x66ccff),
      });
      if (shaderMat) {
        material = shaderMat;
        isShaderMaterial = true;
      } else {
        material = this.createFallbackMaterial(project, baseColor);
      }
    } else {
      material = this.createFallbackMaterial(project, baseColor);
    }

    if (build.city && !isShaderMaterial) {
      // Without the shader, vertex colors separate walls, metal and lights.
      material.vertexColors = true;
      material.onBeforeCompile = (shader) => {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  totalEmissiveRadiance *= vColor * vColor * 2.0;');
      };
    }

    const mesh = new THREE.Mesh(geometry, material);
    // Geometry is already translated up by height/2 in factory (bottom is at 0)
    // So we just place it on top of the foundation
    mesh.position.set(x, foundationHeight, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    setUserData(mesh, { isBuilding: true, project });

    // Store shader materials for animation updates
    if (isShaderMaterial) {
      this.shaderMaterials.set(mesh, material as THREE.ShaderMaterial);
    }

    this.scene.add(mesh);
    this.buildings.push(mesh);

    // Track building by project path for data flow targeting
    this.buildingPathMap.set(project.path, mesh);

    // Edge glow - brighter for bloom pickup when enabled.
    // Lofts need a real crease threshold: at the 1-degree default, a 20-sample
    // superellipse draws every vertical grid line, and twist makes each quad
    // non-planar so its two triangles diverge and the internal diagonals draw
    // too — the tower becomes a glowing triangulated cage. 20 degrees keeps the
    // edges that are actual silhouette events (setback ledges, waist creases,
    // polygon facets). Classic passes 1 explicitly, matching the old default.
    const parametric = build.floors > 0;
    // Neon buildings bring their own outline: only the lines worth lighting.
    const edges = build.city?.outline ?? new THREE.EdgesGeometry(geometry, parametric ? 20 : 1);
    const bloomMultiplier = this.useBloom ? 1.5 : 1.0;
    // Parametric towers carry their own form now (P1 lighting, P2 decks, real
    // stacked masses), so the outline only has to DELINEATE. Left at classic's
    // brightness it does the opposite: status colour x2.5 sits 2.5x over the
    // bloom threshold, and at city zoom that halo is wider than the building,
    // so every tower dissolves into the same green blob and the massing this
    // whole redesign added is erased by the post chain.
    const edgeBoost = parametric
      ? (this.useBloom ? 1.35 : 1.5)
      : (this.useBloom ? 2.5 : 1.8);
    const edgeOpacity = project.status === 'blocked'
      ? (parametric ? 0.55 : 0.8 * bloomMultiplier)
      : project.status === 'active'
        ? (parametric ? 0.42 : 0.5 * bloomMultiplier)
        : 0.3;
    const edgeColor = baseColor.clone().multiplyScalar(
      project.status === 'blocked' ? (parametric ? 1.9 : 3.0) : edgeBoost
    );
    const wireframe = this.makeEdgeLines(edges, edgeColor, Math.min(edgeOpacity, 1.0));
    wireframe.position.copy(mesh.position);
    setUserData(wireframe, { isBuilding: true, project, isEdgeGlow: true });
    this.scene.add(wireframe);
    if (project.status === 'blocked') {
      this.blockedEdgeGlows.push(wireframe);
    }

    // Register in the parts registry — HighlightManager's application target
    this.parts.set(project.path, {
      path: project.path,
      project,
      building: mesh,
      shaderMaterial: isShaderMaterial ? (material as THREE.ShaderMaterial) : null,
      edgeGlow: wireframe,
      outlineStrength: build.city ? 0.5 : 1,
      foundation,
      foundationWireframe,
      foundationHitPad: hitPad,
      label: null,
      state: null,
    });

    // Rooftop detail kit — children of the building mesh so they move and
    // dispose with it (clearCity traverses recursively; raycaster does not).
    // Neon buildings include their own rooftops; only the warning light is separate.
    const roof = build.city
      ? { detail: null, beaconPosition: project.priority === 'critical' ? new THREE.Vector3(...build.city.beacon) : null }
      : RooftopFactory.createRooftop(project, geometry, build.topCenter);
    if (roof.detail) {
      const detailMat = new THREE.MeshStandardMaterial({
        color: 0x232838,
        roughness: 0.55,
        metalness: 0.75,
        flatShading: true,
      });
      const detailMesh = new THREE.Mesh(roof.detail, detailMat);
      detailMesh.castShadow = true;
      setUserData(detailMesh, { isBuilding: true, project, isRoofDetail: true });
      mesh.add(detailMesh);
    }
    if (roof.beaconPosition) {
      const beaconMat = new THREE.MeshStandardMaterial({
        color: 0xff3344,
        emissive: 0xff3344,
        emissiveIntensity: 1.6,
      });
      const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.14, 8, 8), beaconMat);
      beacon.position.copy(roof.beaconPosition);
      setUserData(beacon, { isBuilding: true, project, isRoofDetail: true });
      mesh.add(beacon);
      this.roofBeacons.push(beacon);
    }

    // Quest marker — floating gold gem over projects with open research questions
    if (project.questions && project.questions.length > 0) {
      geometry.computeBoundingBox();
      const topY = geometry.boundingBox ? geometry.boundingBox.max.y : height;
      const questMat = new THREE.MeshStandardMaterial({
        color: 0xffcc44,
        emissive: 0xffaa22,
        emissiveIntensity: 1.2 * this.hdrScale(),
        flatShading: true,
      });
      const gem = new THREE.Mesh(new THREE.OctahedronGeometry(SceneManager.GEM_RADIUS), questMat);
      const baseY = topY + 1.2;
      // Track the roof centerline — leaning presets move it well off local origin
      gem.position.set(build.topCenter.x, baseY, build.topCenter.z);
      setUserData(gem, {
        isBuilding: true,
        project,
        isQuestMarker: true,
        baseY,
        bobPhase: (x * 7 + z * 13) % (Math.PI * 2),
      });
      mesh.add(gem);
      this.questMarkers.push(gem);
    }
  }

  /**
   * Building silhouette selection. Categories with a mapped parametric shape
   * get their GeometryFactory silhouette; everything else falls back to the
   * status/height-driven BuildingFactory shapes (so unmapped categories keep
   * the established look — the old default-to-plain-box behavior flattened
   * the city, which is part of why this wiring was previously reverted).
   *
   * GeometryFactory shapes are CENTER-anchored while createBuilding expects
   * bottom-anchored geometry (base at y=0) — bottom-anchor via bounding box.
   */
  /**
   * Resolve a building's geometry + shader hints (BLD-004). In parametric mode,
   * mapped categories loft a data-true tower (returning its floor count + diagrid
   * flag for the shader); unmapped categories and any error fall back to the
   * classic silhouette. Classic mode is byte-for-byte the prior behavior.
   */
  private buildBuildingGeometry(project: ProjectData): {
    geometry: THREE.BufferGeometry;
    floors: number;
    diagrid: boolean;
    sides: number | null;
    topCenter: { x: number; z: number; y?: number; pointed?: boolean };
    city?: { outline: THREE.BufferGeometry; beacon: readonly [number, number, number] };
  } {
    if (this.buildingStyle === 'neon' && project.dimensions) {
      const building = createCityBuilding({
        path: project.path,
        category: project.category,
        ...this.plotSize(project),
        height: project.dimensions.height,
        critical: project.priority === 'critical',
      });
      return {
        geometry: building.geometry,
        floors: building.floors,
        diagrid: false,
        sides: null,
        topCenter: { x: 0, z: 0 },
        city: { outline: building.outline, beacon: building.beacon },
      };
    }
    if (this.buildingStyle === 'parametric' && project.dimensions) {
      const { width, height, depth } = project.dimensions;
      const preset = presetForProject({ path: project.path, category: project.category, width, height, depth });
      try {
        const geometry = preset.kind === 'stack'
          ? loftStackCached(preset.params)
          : loftTowerCached(preset.params);
        // Both generators are bottom-anchored already; normalize defensively.
        geometry.computeBoundingBox();
        geometry.translate(0, -geometry.boundingBox!.min.y, 0);
        return {
          geometry,
          floors: preset.floors,
          diagrid: preset.diagrid,
          sides: preset.sides,
          // y = the deck, which sits below the parapet lip (the bbox top)
          topCenter: { x: 0, z: 0, y: preset.roofDeckY, pointed: preset.pointedRoof },
        };
      } catch {
        // fall through to classic
      }
    }
    return {
      geometry: this.createBuildingGeometry(project),
      floors: 0,
      diagrid: false,
      sides: null,
      topCenter: { x: 0, z: 0 },
    };
  }

  private createBuildingGeometry(project: ProjectData): THREE.BufferGeometry {
    const { width, height, depth } = project.dimensions!;
    let geometry: THREE.BufferGeometry;

    switch (project.category) {
      case 'web-apps':
        // "The Helix Tower" — twisting tower representing the stack
        geometry = GeometryFactory.createHelixTower(width, height, depth);
        break;
      case 'visualization':
        // "The Data Shard" — the octahedron spans ±h, so pass height/2
        // for a total visual height of `height`
        geometry = GeometryFactory.createDataShard(width * 0.7, height / 2);
        break;
      case 'infrastructure':
        // "The Brutalist Ziggurat" — heavy stepped pyramid
        geometry = GeometryFactory.createZiggurat(width, height, depth);
        break;
      case 'trading':
        // "The Quant Blade" — sharp triangular prism, aggressive
        geometry = GeometryFactory.createQuantBlade(width, height);
        break;
      case 'obsidian-plugins':
        // "The Modular Hive" — hexagonal column
        geometry = GeometryFactory.createHive(width / 2, height);
        break;
      case 'content':
        // "The Memory Core" — ribbed cylinder
        geometry = GeometryFactory.createMemoryCore(width / 2, height);
        break;
      default:
        // Bottom-anchored already — BuildingFactory translates its shapes
        return BuildingFactory.createBuilding(project);
    }

    geometry.computeBoundingBox();
    geometry.translate(0, -geometry.boundingBox!.min.y, 0);
    return geometry;
  }

  /**
   * Render backlink knowledge arcs between buildings. Arcs are violet
   * additive tubes that rise with distance, pulse gently, and thicken with
   * link count. Rebuilt whenever the city rebuilds; cleared via clearLinkArcs.
   */
  /** Render the typed project-graph edges (EDG-001). Delegates to EdgeManager. */
  showLinkArcs(edges: GraphEdge[]): void {
    this.edges.setEdges(edges);
    // A prior hover neighborhood may reference edges that no longer exist.
    this.updateHoverNeighborhood(null);
  }

  clearLinkArcs(): void {
    this.edges?.clear();
    this.highlight?.setHoverNeighbors(new Set());
  }

  /** Toggle which edge types render (EDG-006). */
  setEdgeVisibleTypes(types: Set<EdgeType>): void {
    this.edges.setVisibleTypes(types);
    // Neighborhood set may have changed with visibility.
    this.updateHoverNeighborhood(null);
  }

  /** Neighbors of a path across currently-visible edges (EDG-008 connected set). */
  edgeNeighborsOf(path: string): Set<string> {
    return this.edges.neighborsOf(path);
  }

  /**
   * Toggle one project's visibility without rebuilding geometry (PERF-002).
   * Building children (roof details, beacon, quest gem, orbs) hide with the
   * mesh; scene-level parts (edge glow, foundation, wireframe, hit pad, label)
   * are toggled explicitly. Invisible meshes are skipped by the raycaster, so a
   * hidden building is neither hoverable nor clickable.
   */
  setVisible(path: string, visible: boolean): void {
    const parts = this.parts.get(path);
    if (!parts) return;
    if (parts.building.visible !== visible) {
      this.invalidateShadows(); // hidden casters drop their shadow
      this.contactShadowsDirty = true;
    }
    parts.building.visible = visible;
    parts.edgeGlow.visible = visible;
    parts.foundation.visible = visible;
    parts.foundationWireframe.visible = visible;
    parts.foundationHitPad.visible = visible;
    if (parts.label) parts.label.visible = visible; // label tick also honors building.visible
  }

  /**
   * Apply a whole visibility set (PERF-002 applyView): show `visiblePaths`, hide
   * the rest, and dim the outline/fill of districts with no visible buildings.
   */
  applyVisibility(visiblePaths: Set<string>): void {
    const visibleByCategory = new Map<string, number>();
    for (const [path, parts] of this.parts) {
      const vis = visiblePaths.has(path);
      this.setVisible(path, vis);
      if (vis) visibleByCategory.set(parts.project.category, (visibleByCategory.get(parts.project.category) ?? 0) + 1);
    }
    for (const [category, block] of this.blocks) {
      this.setDistrictDim(block, (visibleByCategory.get(category) ?? 0) === 0);
    }
  }

  private setDistrictDim(block: BlockData, dim: boolean): void {
    const factor = dim ? 0.25 : 1;
    if (block.outline) (block.outline.material as THREE.LineBasicMaterial).opacity = DISTRICT_OUTLINE_OPACITY * factor;
    if (block.fill) (block.fill.material as THREE.MeshBasicMaterial).opacity = DISTRICT_FILL_OPACITY * factor;
  }

  /**
   * Trace-impact overlay (IMP-002): tint the origin, its upstream dependencies
   * (info-blue) and downstream dependents (amber), dim the rest, and boost the
   * origin's edges. Pass null origin to clear.
   */
  setTraceImpact(origin: string | null, upstream: Set<string>, downstream: Set<string>): void {
    this.highlight.setTraceSets(origin, upstream, downstream);
    this.edges.highlightForPath(origin);
  }

  /**
   * Hover neighborhood (INT-008, EDG-008): mark the hovered building's edge
   * neighbors (across visible types) as connected (brighten + always-label)
   * and boost their arcs via EdgeManager.
   */
  private updateHoverNeighborhood(path: string | null): void {
    this.edges.highlightForPath(path);
    const neighbors = path ? this.edges.neighborsOf(path) : new Set<string>();
    this.highlight.setHoverNeighbors(neighbors);
  }

  /**
   * Agent fleet presence: one glowing orb per active agent, orbiting the
   * building it is working on. Each agent id gets a stable hue. Orbs are
   * children of the building mesh (they move and dispose with it); the
   * activity monitor re-sends presence every poll, so rebuilds self-heal.
   */
  updateAgentPresence(agents: AgentOrbInput[]): void {
    const seen = new Set<string>();

    for (const agent of agents) {
      if (!agent.projectPath) continue;
      const building = this.buildingPathMap.get(agent.projectPath);
      if (!building) continue;
      seen.add(agent.id);

      const existing = this.agentOrbs.get(agent.id);

      // Same agent, same building → keep the orb, just refresh its display data.
      if (existing && existing.path === agent.projectPath) {
        existing.info = agent;
        this.applyOrbState(existing);
        continue;
      }

      // Reparent (project changed) or create fresh.
      if (existing) {
        existing.orb.parent?.remove(existing.orb);
        existing.orb.geometry.dispose();
        (existing.orb.material as THREE.Material).dispose();
        this.agentOrbs.delete(agent.id);
      }

      const geo = building.geometry;
      geo.computeBoundingBox();
      const baseY = (geo.boundingBox?.max.y ?? 5) + 1.8;

      // Stable hue per agent id
      let hash = 0;
      for (let i = 0; i < agent.id.length; i++) hash = (hash * 31 + agent.id.charCodeAt(i)) | 0;
      const hue = (((hash % 360) + 360) % 360) / 360;
      const color = new THREE.Color().setHSL(hue, 0.75, 0.6);

      const orb = new THREE.Mesh(
        new THREE.SphereGeometry(SceneManager.ORB_RADIUS, 12, 12),
        new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 1.8 }),
      );
      orb.position.set(0, baseY, 0);
      // isAgentOrb only (not isBuilding) so orb raycasts route to the agent
      // tooltip, not the building tooltip; carries its own session id.
      setUserData(orb, { isAgentOrb: true, agentId: agent.id, project: projectOf(building) });
      building.add(orb);
      const entry: AgentOrbEntry = {
        orb,
        path: agent.projectPath,
        baseY,
        phase: (((hash % 628) + 628) % 628) / 100,
        hue,
        info: agent,
        visual: orbVisualForState(agent.state ?? 'running'),
        completeSince: null,
      };
      this.agentOrbs.set(agent.id, entry);
      this.applyOrbState(entry);
    }

    // Remove orbs for agents that vanished — the monitor re-sends the full
    // session list every poll, so absence = gone.
    for (const [id, entry] of this.agentOrbs) {
      if (seen.has(id)) continue;
      entry.orb.parent?.remove(entry.orb);
      entry.orb.geometry.dispose();
      (entry.orb.material as THREE.Material).dispose();
      this.agentOrbs.delete(id);
    }
  }

  /**
   * Apply per-state visual treatment to one orb (AGT-005): color by state
   * (agent hue when working, amber/red/green/grey otherwise), emissive
   * baseline, and opacity. animate() modulates the pulse + complete-fade
   * around these published baselines and drives the orbit.
   */
  private applyOrbState(entry: AgentOrbEntry): void {
    const state = entry.info.state ?? 'running';
    const visual = orbVisualForState(state);
    entry.visual = visual;

    // Track the moment the orb entered 'complete' so animate() can fade it.
    if (visual.fadeOut) {
      if (entry.completeSince === null) entry.completeSince = this.clock.getElapsedTime();
    } else {
      entry.completeSince = null;
      entry.orb.visible = true;
    }

    const color = visual.color === 'hue'
      ? new THREE.Color().setHSL(entry.hue, 0.75, 0.6)
      : new THREE.Color(visual.color);

    const mat = entry.orb.material as THREE.MeshStandardMaterial;
    mat.color.copy(color);
    mat.emissive.copy(color);
    mat.emissiveIntensity = visual.emissiveBase * this.hdrScale();
    const wantTransparent = visual.opacity < 1;
    if (mat.transparent !== wantTransparent) {
      mat.transparent = wantTransparent;
      mat.needsUpdate = true;
    }
    mat.opacity = visual.opacity;
  }

  /**
   * Present agent conflicts (AGT-008): a persistent pulsing ring at each
   * conflicted building's base (red = high, amber = medium) plus the §8
   * conflict material channel via HighlightManager. Reconciled against the
   * prior set. Conflicts are always same-project, so one ring per building.
   */
  setConflicts(buildings: { path: string; severity: 'high' | 'medium' }[]): void {
    // Collapse to the top severity per building.
    const levels = new Map<string, 'high' | 'medium'>();
    for (const b of buildings) {
      const prev = levels.get(b.path);
      if (!prev || (prev === 'medium' && b.severity === 'high')) levels.set(b.path, b.severity);
    }

    for (const [path, severity] of levels) {
      const building = this.buildingPathMap.get(path);
      if (!building) { levels.delete(path); continue; }

      const existing = this.conflictRings.get(path);
      if (existing && existing.severity === severity) continue;
      if (existing) { this.disposeRing(existing.mesh); this.conflictRings.delete(path); }

      const project = projectOf(building) as ProjectData;
      const half = (project.dimensions?.width ?? 3) / 2;
      const color = new THREE.Color(severity === 'high' ? 0xff3333 : 0xffaa33).multiplyScalar(this.hdrScale());
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(half + 0.4, half + 0.9, 48),
        new THREE.MeshBasicMaterial({
          color, transparent: true, opacity: 0.7, side: THREE.DoubleSide,
          blending: THREE.AdditiveBlending, depthWrite: false,
        }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(building.position.x, 0.12, building.position.z);
      setUserData(ring, { isConflictRing: true });
      this.scene.add(ring);
      this.conflictRings.set(path, { mesh: ring, severity });
    }

    // Remove rings for buildings no longer in conflict.
    for (const [path, entry] of this.conflictRings) {
      if (levels.has(path)) continue;
      this.disposeRing(entry.mesh);
      this.conflictRings.delete(path);
    }

    this.highlight.setConflictLevels(levels);
  }

  private disposeRing(mesh: THREE.Mesh): void {
    mesh.parent?.remove(mesh);
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  }

  private clearConflictRings(): void {
    for (const entry of this.conflictRings.values()) this.disposeRing(entry.mesh);
    this.conflictRings.clear();
    this.highlight?.setConflictLevels(new Map());
  }

  /**
   * Quest-resolved celebration: an expanding emerald shockwave ring at the
   * building's base. Self-disposing after ~1.5s.
   */
  flashBuilding(projectPath: string, colorHex = 0x22ff88): void {
    const building = this.buildingPathMap.get(projectPath);
    if (!building) return;

    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.9, 1.15, 40),
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(colorHex).multiplyScalar(this.hdrScale()),
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(building.position.x, 0.15, building.position.z);
    setUserData(ring, { isQuestBurst: true });
    this.scene.add(ring);
    this.questBursts.push({ mesh: ring, start: this.clock.getElapsedTime() });
  }

  /**
   * Recolor buildings (and their edge glows) for a data-visualization layer.
   * Colors map project path → hex color; buildings absent from the map keep
   * their status color. Call right after buildCity — rebuilding restores
   * status colors, so there is no separate clear step.
   */
  applyLayerColors(colors: Map<string, number> | null): void {
    // Lens colors own baseColor in the resolver; buildings absent from the
    // map keep their status color. Edge glows retint via the same pass.
    this.highlight.setLensColors(colors);
  }

  /**
   * Needs-Attention lens (TRI-002): warned buildings take a severity color,
   * every other building dims. Pass null to clear it.
   */
  setAttentionLens(colors: Map<string, number> | null): void {
    this.highlight.setAttentionLens(colors);
  }

  private createFallbackMaterial(project: ProjectData, baseColor: THREE.Color): THREE.MeshStandardMaterial {
    const emissiveIntensity = project.status === 'blocked' ? 0.3 :
      project.status === 'active' ? 0.2 : 0.1;

    return new THREE.MeshStandardMaterial({
      color: baseColor,
      roughness: 0.2,
      metalness: 0.8,
      emissive: baseColor,
      emissiveIntensity,
      flatShading: true,  // Critical for "Low Poly Sci-Fi" look
    });
  }

  private createSmartLabels(projects: ProjectData[]): void {
    // Labels positioned directly above buildings (same X, Z as building)
    const labelHeight = 2.5;

    for (const project of projects) {
      if (!project.position || !project.dimensions) continue;

      const buildingTop = new THREE.Vector3(
        project.position.x,
        project.dimensions.height + 0.8, // Account for foundation
        project.position.z
      );

      // Label directly above building (same X, Z)
      const labelPos = new THREE.Vector3(
        project.position.x,
        buildingTop.y + labelHeight,
        project.position.z
      );

      // Create label
      const labelDiv = document.createElement('div');
      labelDiv.className = 'hypernovum-building-label';
      labelDiv.textContent = project.title;
      const label = new CSS2DObject(labelDiv);
      label.position.copy(labelPos);
      setUserData(label, { isLabel: true });
      this.scene.add(label);

      this.labels.push({ project, buildingPos: buildingTop, labelPos, label });

      const entry = this.parts.get(project.path);
      if (entry) entry.label = label;
    }
  }

  /**
   * Label visibility policy (INT-006): hide distant 'normal' labels, always
   * show selected/hovered/connected/warning labels, and honor the showLabels
   * master toggle. Runs on a 4Hz tick (cheap ~N distance ops), no DOM churn
   * beyond CSS2DRenderer's own visible→display handling.
   */
  private updateLabelVisibility(): void {
    const camPos = this.camera.position;
    // Threshold scales with city radius so labels cull relative to city size.
    const threshold = Math.max(this.cityBounds.radius * 2.2, 60);
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const st = this.store?.getState();
    // LBL-001: labels that pass the policy compete for screen space below.
    const boxes: LabelBox[] = [];
    const contenders = new Map<string, CSS2DObject>();
    const contend = (id: string, label: CSS2DObject, priority: number) => {
      const box = this.labelScreenBox(id, label, w, h, priority);
      if (box) {
        boxes.push(box);
        contenders.set(id, label);
      } else {
        label.visible = true; // off-screen / behind the camera: CSS2DRenderer handles it
      }
    };

    for (const [category, block] of this.blocks) {
      if (block.label) contend(`category:${category}`, block.label, LABEL_PRIORITY.category);
    }
    for (const entry of this.parts.values()) {
      if (!entry.label) continue;
      // A filtered-out (hidden) building never shows its label (PERF-002).
      if (!entry.building.visible) { entry.label.visible = false; continue; }
      const tier: LabelTier = entry.state?.labelTier ?? 'normal';
      const dist = camPos.distanceTo(entry.label.position);
      if (!labelVisible(tier, this.showLabels, dist, threshold)) { entry.label.visible = false; continue; }
      contend(entry.path, entry.label, labelPriority({
        selected: st?.selectedPath === entry.path,
        hovered: st?.hoveredPath === entry.path,
        pinned: tier === 'always',
        projectPriority: entry.project.priority,
      }));
    }

    const visible = resolveLabelCollisions(boxes);
    for (const [id, label] of contenders) label.visible = visible.has(id);
  }

  /** Label sizes, measured once from the DOM (text never changes). */
  private labelSizes = new WeakMap<HTMLElement, { width: number; height: number }>();
  private labelProjection = new THREE.Vector3();

  /**
   * A label's centred screen rect (CSS2DObject centres its element on the
   * projected point), or null when the anchor is off-screen or behind the
   * camera. A label never shown yet has no layout size, so its size is
   * estimated from its text until it can be measured.
   */
  private labelScreenBox(id: string, label: CSS2DObject, w: number, h: number, priority: number): LabelBox | null {
    const v = label.getWorldPosition(this.labelProjection).project(this.camera);
    if (v.z < -1 || v.z > 1 || v.x < -1.2 || v.x > 1.2 || v.y < -1.2 || v.y > 1.2) return null;
    const el = label.element;
    let size = this.labelSizes.get(el);
    if (!size) {
      const width = el.offsetWidth;
      if (width > 0) {
        size = { width, height: el.offsetHeight };
        this.labelSizes.set(el, size);
      }
    }
    const estimate = { width: (el.textContent?.length ?? 8) * 6.5 + 14, height: 18 };
    const { width, height } = size ?? estimate;
    return { id, x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h, width, height, priority };
  }

  private getStatusColor(status: string): THREE.Color {
    // Unified palette (types.STATUS_COLORS) — shared with the shader path
    return new THREE.Color(statusColor(status));
  }

  /** A LineMaterial sized in CSS pixels, sharing the scene's resolution vector (GFX-004). */
  private lineMaterial(color: THREE.Color, opacity: number, widthPx: number): LineMaterial {
    // The color is stored by reference in the uniform: always pass a fresh Color.
    const mat = new LineMaterial({ color, linewidth: widthPx, transparent: true, opacity });
    mat.fog = true; // fade with the scene fog like the LineBasicMaterials did
    mat.uniforms.resolution.value = this.lineResolution;
    return mat;
  }

  /** District outline / leader / bracket polyline (GFX-004). */
  private makeGroundLine(points: THREE.Vector3[], color: THREE.ColorRepresentation, opacity: number): GroundLine {
    if (!this.wideLines) {
      return new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(points),
        new THREE.LineBasicMaterial({ color, transparent: true, opacity }),
      );
    }
    const geometry = new LineGeometry();
    geometry.setPositions(points.flatMap((p) => [p.x, p.y, p.z]));
    return new Line2(geometry, this.lineMaterial(new THREE.Color(color), opacity, SceneManager.OUTLINE_WIDTH_PX));
  }

  /**
   * Replace a ground line's points with absolute coordinates. moveBlock offsets
   * a Line2 by its position (cheap, no buffer rebuild), so absolute points also
   * reset that offset.
   */
  private setGroundLinePoints(line: GroundLine, points: [number, number, number][]): void {
    if (line instanceof Line2) {
      line.geometry.setPositions(points.flat());
      line.position.set(0, 0, 0);
      return;
    }
    const pos = line.geometry.attributes.position as THREE.BufferAttribute;
    points.forEach((p, i) => pos.setXYZ(i, p[0], p[1], p[2]));
    pos.needsUpdate = true;
  }

  /** A building's edge-glow outline (GFX-004). Consumes the EdgesGeometry. */
  private makeEdgeLines(edges: THREE.BufferGeometry, color: THREE.Color, opacity: number): EdgeLines {
    if (!this.wideLines) {
      return new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
    }
    const geometry = new LineSegmentsGeometry().fromEdgesGeometry(edges as THREE.EdgesGeometry);
    edges.dispose();
    return new LineSegments2(geometry, this.lineMaterial(color, opacity, SceneManager.EDGE_WIDTH_PX));
  }

  private cityFrameFor(projects: ProjectData[]): CityFrame | null {
    const points: { x: number; z: number }[] = [];
    for (const p of projects) if (p.position) points.push(p.position);
    return computeCityFrame(points);
  }

  private fitCameraToCity(projects: ProjectData[]): void {
    const pose = this.overviewPose(projects);
    if (!pose) return;
    this.cameraGlide++;
    this.camera.position.copy(pose.position);
    this.controls.target.copy(pose.target);
    this.controls.update();
    this.overviewCamera = this.camera.position.clone();
  }

  /** Fit the overview again after the pane changed size, unless the user has moved the camera. */
  refitOverview(): void {
    if (!this.overviewCamera || this.overviewCamera.distanceTo(this.camera.position) > 0.05) return;
    this.fitCameraToCity(this.buildings.flatMap(b => projectOf(b) ?? []));
  }

  /**
   * Tell the camera which part of the canvas is unobstructed by HUD panels
   * (HUD-001). The next overview framing (first open, Space / Reset camera)
   * fits the city into it instead of behind the panels. Doesn't move the
   * camera by itself. Pass null to frame into the whole canvas again.
   */
  setFramingRect(rect: ScreenRect | null): void {
    this.framingRect = rect && rect.width > 0 && rect.height > 0 ? { ...rect } : null;
  }

  /** The city's world box for framing: district outlines, their labels, and the tallest roof. */
  private framingBox(projects: ProjectData[]): FramingBox | null {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const pad = 3; // outline padding (addBlockOutlines)
    for (const block of this.blocks.values()) {
      minX = Math.min(minX, block.bounds.minX - pad - 12); // category label sits left of the outline
      maxX = Math.max(maxX, block.bounds.maxX + pad);
      minZ = Math.min(minZ, block.bounds.minZ - pad);
      maxZ = Math.max(maxZ, block.bounds.maxZ + pad);
    }
    if (minX === Infinity) {
      for (const p of projects) {
        if (!p.position) continue;
        minX = Math.min(minX, p.position.x - 4);
        maxX = Math.max(maxX, p.position.x + 4);
        minZ = Math.min(minZ, p.position.z - 4);
        maxZ = Math.max(maxZ, p.position.z + 4);
      }
    }
    if (minX === Infinity) return null;
    let maxY = 6;
    for (const b of this.buildings) {
      if (!b.geometry.boundingBox) b.geometry.computeBoundingBox();
      maxY = Math.max(maxY, b.position.y + (b.geometry.boundingBox?.max.y ?? 0) + 3); // + label
    }
    return { minX, maxX, minZ, maxZ, maxY };
  }

  /** Default overview pose: panel-aware when a framing rect is set (HUD-001). */
  private overviewPose(projects: ProjectData[]): { position: THREE.Vector3; target: THREE.Vector3 } | null {
    const frame = this.cityFrameFor(projects);
    if (!frame) return null;
    // Pan clamp follows the city whichever framing is used.
    this.cityBounds = { centerX: frame.centerX, centerZ: frame.centerZ, radius: frame.radius };

    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    const box = this.framingRect && w > 0 && h > 0 ? this.framingBox(projects) : null;
    if (!box || !this.framingRect) {
      return {
        position: new THREE.Vector3(frame.position.x, frame.position.y, frame.position.z),
        target: new THREE.Vector3(frame.centerX, 0, frame.centerZ),
      };
    }
    const solved = frameBoxInRect({
      box,
      fov: this.camera.fov,
      aspect: w / h,
      viewDir: SceneManager.OVERVIEW_DIR,
      canvas: { width: w, height: h },
      rect: this.framingRect,
      minDistance: this.controls.minDistance,
      maxDistance: this.controls.maxDistance,
    });
    // Keep the solved target inside the pan clamp.
    const off = Math.hypot(solved.target.x - frame.centerX, solved.target.z - frame.centerZ);
    if (off + 10 > this.cityBounds.radius) this.cityBounds.radius = off + 10;
    return { position: solved.position, target: solved.target };
  }

  /**
   * Post-build camera policy (CAM-001). The pan clamp always follows the new
   * city, but the camera itself only moves on the view's first build, on an
   * empty → non-empty transition, or when the host asks for a refit. Anything
   * else — a note save, Prepare vault, a lens change — keeps the user's view.
   */
  private frameAfterBuild(projects: ProjectData[], refit: boolean): void {
    const frame = this.cityFrameFor(projects);
    if (frame) this.cityBounds = { centerX: frame.centerX, centerZ: frame.centerZ, radius: frame.radius };

    const frameNow = shouldFrameOnBuild({
      hasFramed: this.hasFramed,
      previousCount: this.lastProjectCount,
      count: projects.length,
      refit,
    });
    if (frameNow) {
      if (!this.hasFramed && this.initialCamera) this.setCameraState(this.initialCamera);
      else this.fitCameraToCity(projects);
      this.hasFramed = true;
    }
    this.initialCamera = null; // only ever applies to the first build
    this.lastProjectCount = projects.length;

    // Auto quality (GFX-009): measure ~2 s of frames once a city is on screen.
    if (this.qualitySetting === 'auto' && !this.autoProbeDone && !this.autoProbe && projects.length > 0) {
      this.autoProbe = { startAt: performance.now() + 300, stats: new FrameStats(600) };
    }
  }

  /**
   * Re-render the static shadow map on the next frame (GFX-007). Core calls
   * this whenever it moves or hides a shadow caster; a host that moves casters
   * itself (animated decor, lifted districts) must call it too.
   */
  invalidateShadows(): void {
    this.renderer.shadowMap.needsUpdate = true;
  }

  /** Fit the key light's shadow camera to the current buildings (GFX-007). */
  private fitShadowCamera(): void {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, maxY = 0;
    for (const b of this.buildings) {
      const p = projectOf(b);
      if (!p?.position || !p.dimensions) continue;
      const half = Math.max(p.dimensions.width, p.dimensions.depth) / 2 + 1;
      minX = Math.min(minX, b.position.x - half);
      maxX = Math.max(maxX, b.position.x + half);
      minZ = Math.min(minZ, b.position.z - half);
      maxZ = Math.max(maxZ, b.position.z + half);
      if (!b.geometry.boundingBox) b.geometry.computeBoundingBox();
      maxY = Math.max(maxY, b.position.y + (b.geometry.boundingBox?.max.y ?? p.dimensions.height));
    }
    if (minX === Infinity) return;

    const f = fitShadowFrustum({ minX, maxX, minZ, maxZ, maxY });
    const light = this.keyLight;
    light.target.position.set(f.center.x, f.center.y, f.center.z);
    light.target.updateMatrixWorld();
    light.position.copy(SceneManager.KEY_LIGHT_DIR).multiplyScalar(f.distance).add(light.target.position);
    const cam = light.shadow.camera;
    cam.left = -f.halfSize;
    cam.right = f.halfSize;
    cam.top = f.halfSize;
    cam.bottom = -f.halfSize;
    cam.near = f.near;
    cam.far = f.far;
    cam.updateProjectionMatrix();
    this.invalidateShadows();
  }

  private markerWorldPos = new THREE.Vector3();

  /**
   * VIS-001: quest gems and agent orbs keep a minimum on-screen size. At the
   * overview distance they rendered at a few pixels; each frame they scale up
   * just enough to stay ~12 px across (capped), and shrink back to their
   * modelled size up close. Orbs are their own raycast targets, so hover
   * follows the drawn size automatically.
   */
  private keepMarkersReadable(): void {
    const h = this.container.clientHeight;
    if (h <= 0) return;
    const fit = (mesh: THREE.Mesh, radius: number) => {
      mesh.getWorldPosition(this.markerWorldPos);
      const parentScale = mesh.parent ? mesh.parent.scale.x : 1;
      const dist = this.markerWorldPos.distanceTo(this.camera.position);
      mesh.scale.setScalar(markerScale(radius * parentScale, dist, this.camera.fov, h));
    };
    for (const entry of this.agentOrbs.values()) fit(entry.orb, SceneManager.ORB_RADIUS);
    for (const gem of this.questMarkers) fit(gem, SceneManager.GEM_RADIUS);
  }

  /** Current camera pose, for a host to restore after a view reload (CAM-001). */
  getCameraState(): CameraState {
    const p = this.camera.position;
    const t = this.controls.target;
    return { position: { x: p.x, y: p.y, z: p.z }, target: { x: t.x, y: t.y, z: t.z } };
  }

  /** Move the camera to a saved pose (CAM-001). */
  setCameraState(state: CameraState): void {
    this.cameraGlide++;
    const { position: p, target: t } = state;
    if (![p.x, p.y, p.z, t.x, t.y, t.z].every(Number.isFinite)) return;
    this.camera.position.set(p.x, p.y, p.z);
    this.controls.target.set(t.x, t.y, t.z);
    this.controls.update();
  }

  private onMouseMove(event: MouseEvent): void {
    // NDC from the CANVAS rect, not the container — the container (Obsidian's
    // view-content) can carry theme padding, which offsets every hover ray
    // while clicks (BuildingRaycaster, canvas-rect) stay exact.
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.mouse, this.camera);

    // Handle building move mode dragging
    if (this.isDragging && this.movingBuilding) {
      const intersectPoint = new THREE.Vector3();
      this.raycaster.ray.intersectPlane(this.groundPlane, intersectPoint);

      // Accumulate raw movement
      this.dragAccumulator.x += intersectPoint.x - this.buildingDragStart.x;
      this.dragAccumulator.y += intersectPoint.z - this.buildingDragStart.z;

      // Snap to grid
      const snappedX = Math.round(this.dragAccumulator.x / this.gridSize) * this.gridSize;
      const snappedZ = Math.round(this.dragAccumulator.y / this.gridSize) * this.gridSize;

      if (snappedX !== 0 || snappedZ !== 0) {
        this.moveSingleBuilding(this.movingBuilding, snappedX, snappedZ);
        this.dragAccumulator.x -= snappedX;
        this.dragAccumulator.y -= snappedZ;
      }

      this.buildingDragStart.copy(intersectPoint);
      return;
    }

    // Handle active block dragging with grid snapping
    if (this.isDragging && this.draggedBlock) {
      const intersectPoint = new THREE.Vector3();
      this.raycaster.ray.intersectPlane(this.groundPlane, intersectPoint);

      // Accumulate raw movement
      this.dragAccumulator.x += intersectPoint.x - this.dragStartPoint.x;
      this.dragAccumulator.y += intersectPoint.z - this.dragStartPoint.z;

      // Snap to grid - only move when accumulated enough
      const snappedX = Math.round(this.dragAccumulator.x / this.gridSize) * this.gridSize;
      const snappedZ = Math.round(this.dragAccumulator.y / this.gridSize) * this.gridSize;

      if (snappedX !== 0 || snappedZ !== 0) {
        this.moveBlock(this.draggedBlock.category, snappedX, snappedZ);
        // Track cumulative offset for saving
        const currentOffset = this.blockOffsets.get(this.draggedBlock.category) || { offsetX: 0, offsetZ: 0 };
        this.blockOffsets.set(this.draggedBlock.category, {
          offsetX: currentOffset.offsetX + snappedX,
          offsetZ: currentOffset.offsetZ + snappedZ,
        });
        // Subtract the snapped amount from accumulator
        this.dragAccumulator.x -= snappedX;
        this.dragAccumulator.y -= snappedZ;
      }

      this.dragStartPoint.copy(intersectPoint);
      return;
    }

    // Candidate hits up front, so hover priority can be resolved by depth
    // (a building in front of a handle hitbox keeps its own tooltip).
    const handleHits = this.raycaster.intersectObjects(this.handleHitBoxes, false);
    const buildingHits = this.raycaster.intersectObjects(this.buildings, false);
    const foundationHits = this.raycaster.intersectObjects(this.foundationHitPads, false);

    // Reset previous handle-hover glow (re-applied below if still frontmost).
    if (this.hoveredHandle) {
      const mat = this.hoveredHandle.material as THREE.MeshStandardMaterial;
      if (mat.emissiveIntensity !== undefined) mat.emissiveIntensity = 0.3;
      this.hoveredHandle = null;
    }

    // Clear tooltip + leader line
    if (this.tooltip) {
      this.scene.remove(this.tooltip);
      this.tooltip = null;
    }
    if (this.tooltipLeader) {
      this.tooltipLeader.traverse((child: THREE.Object3D) => {
        // Only meshes/lines carry geometry+material; Object3D itself does not.
        if (child instanceof THREE.Mesh) disposeRenderable(child);
        else if (child instanceof THREE.Line) disposeRenderable(child);
      });
      this.scene.remove(this.tooltipLeader);
      this.tooltipLeader = null;
    }

    // Agent orbs take hover priority over buildings — they are the point of the
    // scene, and are children of buildings so they need an explicit target list
    // (the non-recursive scene raycast never reaches them). See §2 note 6.
    if (this.agentOrbs.size > 0) {
      const orbTargets: THREE.Mesh[] = [];
      for (const e of this.agentOrbs.values()) orbTargets.push(e.orb);
      const orbHits = this.raycaster.intersectObjects(orbTargets, false);
      // three's raycaster ignores .visible — skip orbs of hidden buildings.
      const orbHit = orbHits.find((h) => isSceneVisible(h.object));
      if (orbHit) {
        const agentId = ud(orbHit.object).agentId as string;
        const entry = this.agentOrbs.get(agentId);
        if (entry) {
          this.showAgentTooltip(entry);
          this.setCursor('pointer');
          if (this.store) {
            const st = this.store.getState();
            if (st.hoveredAgentId !== agentId) st.hoverAgent(agentId);
            if (st.hoveredPath !== null) st.hover(null);
          }
          this.updateHoverNeighborhood(null); // orb hover suppresses building neighborhood
          return;
        }
      }
    }
    // No orb hovered — release any agent-hover state + cursor.
    if (this.store && this.store.getState().hoveredAgentId !== null) {
      this.store.getState().hoverAgent(null);
    }
    this.setCursor('default');

    // First VISIBLE hit per array — hidden (filtered-out) buildings must not be
    // hoverable, nor may they steal hover from a visible building behind them.
    const buildingHit = buildingHits.find((h) => isSceneVisible(h.object));
    const foundationHit = foundationHits.find((h) => isSceneVisible(h.object));

    // District drag handle: hover it ONLY when it is the frontmost object. A
    // building or its foundation in front of the (invisible) hitbox keeps its
    // tooltip — the handle no longer overrides hover for buildings behind it.
    const nearestContent = Math.min(
      buildingHit ? buildingHit.distance : Infinity,
      foundationHit ? foundationHit.distance : Infinity,
    );
    if (handleHits.length > 0 && handleHits[0].distance < nearestContent) {
      const hitBox = handleHits[0].object as THREE.Mesh;
      if (ud(hitBox).isDragHandle) {
        const visualHandle = (ud(hitBox).visualHandle ?? hitBox) as THREE.Mesh;
        this.hoveredHandle = visualHandle;
        const mat = visualHandle.material as THREE.MeshStandardMaterial;
        if (mat.emissiveIntensity !== undefined) mat.emissiveIntensity = 0.8;
        this.setCursor('grab');
        return;
      }
    }

    // Determine which project is hovered (building takes priority, then foundation)
    let hoveredProject: ProjectData | null = null;
    let tooltipPos: THREE.Vector3 | null = null;
    let tooltipHeight = 0;
    let tooltipVariant: 'building' | 'foundation' = 'building';

    if (buildingHit) {
      const hit = buildingHit.object as THREE.Mesh;
      if (ud(hit).isBuilding && projectOf(hit)) {
        hoveredProject = projectOf(hit) as ProjectData;
        tooltipPos = hit.position;
        tooltipHeight = hoveredProject.dimensions!.height + 0.8;
      }
    } else if (foundationHit) {
      const hitPad = foundationHit.object as THREE.Mesh;
      if (ud(hitPad).isFoundation && projectOf(hitPad)) {
        const visualFoundation = (ud(hitPad).visualFoundation ?? hitPad) as THREE.Mesh;
        hoveredProject = projectOf(hitPad) as ProjectData;
        tooltipPos = visualFoundation.position;
        tooltipHeight = 0.8;
        tooltipVariant = 'foundation';
      }
    }

    if (hoveredProject && tooltipPos) {
      this.showTooltip(hoveredProject, tooltipPos, tooltipHeight, tooltipVariant);
    }

    // Mirror hover into the shared store (only on change)
    const hoveredPath = hoveredProject?.path ?? null;
    if (this.store && this.store.getState().hoveredPath !== hoveredPath) {
      this.store.getState().hover(hoveredPath);
    }
    this.updateHoverNeighborhood(hoveredPath);
  }

  private onMouseDown(event: MouseEvent): void {
    if (event.button !== 0) return; // Only left click

    // Canvas rect, not container rect — see onMouseMove
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;

    this.raycaster.setFromCamera(this.mouse, this.camera);

    // Check if clicking elsewhere to exit building move mode
    if (this.movingBuilding) {
      const buildingHits = this.raycaster.intersectObjects([this.movingBuilding], false);
      if (buildingHits.length === 0) {
        // Clicked elsewhere - exit move mode
        this.exitBuildingMoveMode();
        return;
      }
      // Start dragging the building
      const intersectPoint = new THREE.Vector3();
      this.raycaster.ray.intersectPlane(this.groundPlane, intersectPoint);
      this.buildingDragStart.copy(intersectPoint);
      this.isDragging = true;
      this.controls.enabled = false;
      this.setCursor('grabbing');
      this.dragAccumulator.set(0, 0);
      return;
    }

    // (Double-click no longer enters move mode — it opens the note.
    //  Move mode is explicit via the context menu.)

    // Check for drag handle clicks (use larger hitboxes)
    const handleHits = this.raycaster.intersectObjects(this.handleHitBoxes, false);

    if (handleHits.length > 0) {
      const hit = handleHits[0].object as THREE.Mesh;
      const category = ud(hit).category as string;
      const block = this.blocks.get(category);

      if (block) {
        this.isDragging = true;
        this.draggedBlock = block;
        this.controls.enabled = false; // Disable camera controls while dragging
        this.setCursor('grabbing');
        this.dragAccumulator.set(0, 0); // Reset accumulator

        // Get initial intersection point on ground plane
        const intersectPoint = new THREE.Vector3();
        this.raycaster.ray.intersectPlane(this.groundPlane, intersectPoint);
        this.dragStartPoint.copy(intersectPoint);
      }
    }
  }

  private enterBuildingMoveMode(building: THREE.Mesh): void {
    this.movingBuilding = building;
    this.movingBuildingOriginalPos.copy(building.position);

    // Visual feedback (bright glow) applied by HighlightManager via the store
    const path = projectOf(building)?.path;
    if (path) this.store?.getState().enterMoveMode(path);

    // Highlight the parent block outline + fill
    const cat = projectOf(building)?.category;
    if (cat) {
      const block = this.blocks.get(cat);
      if (block) {
        if (block.outline) (block.outline.material as THREE.LineBasicMaterial).opacity = 0.7;
        if (block.fill) (block.fill.material as THREE.MeshBasicMaterial).opacity = DISTRICT_FILL_OPACITY * 2.5;
      }
    }

    this.setCursor('move');

    // Show move mode indicator
    this.showMoveModeIndicator(building);
  }

  private exitBuildingMoveMode(): void {
    if (!this.movingBuilding) return;

    // Visual restore handled by HighlightManager when move mode clears
    this.store?.getState().exitMoveMode();

    // Restore block outline + fill to default
    const cat = projectOf(this.movingBuilding)?.category;
    if (cat) {
      const block = this.blocks.get(cat);
      if (block) {
        if (block.outline) (block.outline.material as THREE.LineBasicMaterial).opacity = DISTRICT_OUTLINE_OPACITY;
        if (block.fill) (block.fill.material as THREE.MeshBasicMaterial).opacity = DISTRICT_FILL_OPACITY;
      }
    }

    this.movingBuilding = null;
    this.setCursor('default');

    // Remove move mode indicator
    this.hideMoveModeIndicator();
  }

  private showMoveModeIndicator(building: THREE.Mesh): void {
    // Remove existing indicator
    this.hideMoveModeIndicator();

    const div = document.createElement('div');
    div.className = 'hypernovum-move-indicator';
    // Sentence case in the string; the HUD's all-caps look comes from CSS
    // text-transform, so the two don't have to disagree.
    div.textContent = 'Move mode — click elsewhere to exit';
    div.id = 'hypernovum-move-indicator';
    this.container.appendChild(div);
  }

  private hideMoveModeIndicator(): void {
    const existing = document.getElementById('hypernovum-move-indicator');
    if (existing) existing.remove();
  }

  /** True briefly after a drag ends — lets the click handler swallow the drag's click */
  wasRecentlyDragging(): boolean {
    return performance.now() - this.dragEndAt < 300;
  }

  /** Enter move mode from the context menu (the only entry point) */
  enterBuildingMoveModeByPath(projectPath: string): boolean {
    const building = this.buildingPathMap.get(projectPath);
    if (!building) return false;
    this.enterBuildingMoveMode(building);
    // Keyboard Escape is canvas-focus-gated — make sure the canvas has focus
    this.renderer.domElement.focus();
    return true;
  }

  /** Exit move mode if active (Escape / view-level clear) */
  exitMoveModeIfActive(): boolean {
    if (!this.movingBuilding) return false;
    this.exitBuildingMoveMode();
    return true;
  }

  isInMoveMode(): boolean {
    return this.movingBuilding !== null;
  }

  private onMouseUp(_event: MouseEvent): void {
    if (this.isDragging) {
      this.dragEndAt = performance.now();
      // A drag can grow the city past the shadow frustum (GFX-007).
      this.fitShadowCamera();
      if (this.draggedBlock) {
        // Persist the internal state immediately so background rebuilds (e.g. file edits)
        // do not revert the user's manual dragging before they hit the Save Layout button.
        const offset = this.blockOffsets.get(this.draggedBlock.category);
        if (offset) {
          this.savedPositions.set(this.draggedBlock.category, { ...offset });
        }
      }

      this.isDragging = false;
      this.draggedBlock = null;
      this.controls.enabled = true; // Re-enable camera controls

      // Keep move cursor if still in building move mode
      if (this.movingBuilding) {
        this.setCursor('move');
      } else {
        this.setCursor(this.hoveredHandle ? 'grab' : 'default');
      }
    }
  }

  private moveSingleBuilding(building: THREE.Mesh, deltaX: number, deltaZ: number): void {
    const project = projectOf(building) as ProjectData;
    if (!project) return;
    this.invalidateShadows();
    this.contactShadowsDirty = true;

    // Move the building mesh
    building.position.x += deltaX;
    building.position.z += deltaZ;

    // Update project position data
    if (project.position) {
      project.position.x += deltaX;
      project.position.z += deltaZ;
    }

    // Move associated foundation and hit pads
    for (const foundation of this.foundations) {
      if (projectOf(foundation) === project) {
        foundation.position.x += deltaX;
        foundation.position.z += deltaZ;
      }
    }
    for (const hitPad of this.foundationHitPads) {
      if (projectOf(hitPad) === project) {
        hitPad.position.x += deltaX;
        hitPad.position.z += deltaZ;
      }
    }

    // Move wireframes (foundation and building edges)
    this.scene.traverse((obj) => {
      if ((obj instanceof THREE.LineSegments || obj instanceof LineSegments2) && projectOf(obj) === project) {
        obj.position.x += deltaX;
        obj.position.z += deltaZ;
      }
    });

    // Move building label
    for (const labelInfo of this.labels) {
      if (labelInfo.project === project) {
        labelInfo.label.position.x += deltaX;
        labelInfo.label.position.z += deltaZ;
        labelInfo.buildingPos.x += deltaX;
        labelInfo.buildingPos.z += deltaZ;
        labelInfo.labelPos.x += deltaX;
        labelInfo.labelPos.z += deltaZ;
      }
    }

    // Recalc block bounds after single building move
    const cat = projectOf(building)?.category;
    if (cat) this.recalcBlockBounds(cat);
  }

  private placePylons(pylons: THREE.Mesh[], bounds: BlockData['bounds'], padding: number): void {
    const { minX, maxX, minZ, maxZ } = bounds;
    const corners = [[minX - padding, minZ - padding], [maxX + padding, minZ - padding], [maxX + padding, maxZ + padding], [minX - padding, maxZ + padding]];
    pylons.forEach((pylon, i) => pylon.position.set(corners[i][0], 0, corners[i][1]));
  }

  private recalcBlockBounds(category: string): void {
    const block = this.blocks.get(category);
    if (!block) return;

    // Compute new bounds from all buildings in this category
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let found = 0;
    for (const b of this.buildings) {
      const p = projectOf(b) as ProjectData;
      if (!p || p.category !== category) continue;
      found++;
      const pos = p.position;
      const dim = p.dimensions;
      if (!pos || !dim) continue;
      const halfW = dim.width / 2;
      const halfD = dim.depth / 2;
      minX = Math.min(minX, pos.x - halfW);
      maxX = Math.max(maxX, pos.x + halfW);
      minZ = Math.min(minZ, pos.z - halfD);
      maxZ = Math.max(maxZ, pos.z + halfD);
    }
    if (found === 0) return;

    // Epsilon check — skip if bounds didn't change
    const eps = 0.01;
    const ob = block.bounds;
    if (Math.abs(ob.minX - minX) < eps && Math.abs(ob.maxX - maxX) < eps &&
        Math.abs(ob.minZ - minZ) < eps && Math.abs(ob.maxZ - maxZ) < eps) return;

    block.bounds = { minX, maxX, minZ, maxZ };
    const padding = 3;

    // 1. Update outline vertices (5-point closed rectangle)
    if (block.outline) {
      this.setGroundLinePoints(block.outline, [
        [minX - padding, 0.05, minZ - padding],
        [maxX + padding, 0.05, minZ - padding],
        [maxX + padding, 0.05, maxZ + padding],
        [minX - padding, 0.05, maxZ + padding],
        [minX - padding, 0.05, minZ - padding],
      ]);
    }

    // 2. Dispose + recreate fill geometry
    if (block.fill) {
      block.fill.geometry.dispose();
      block.fill.geometry = new THREE.PlaneGeometry(
        maxX - minX + padding * 2, maxZ - minZ + padding * 2
      );
      block.fill.position.set((minX + maxX) / 2, 0.03, (minZ + maxZ) / 2);
    }

    this.placePylons(block.pylons, block.bounds, padding);

    // 3. Reposition label, leader line, dot to new left edge
    const labelX = minX - padding - 6;
    const labelZ = (minZ + maxZ) / 2;
    const labelY = 1.5;
    if (block.label) {
      block.label.position.set(labelX, labelY, labelZ);
    }
    if (block.leaderLine) {
      const horizontalEnd = labelX + 3;
      this.setGroundLinePoints(block.leaderLine, [
        [labelX + 1.5, labelY - 0.5, labelZ],
        [horizontalEnd, labelY - 0.5, labelZ],
        [minX - padding, 0.1, labelZ],
      ]);
    }
    if (block.dot) {
      block.dot.position.set(minX - padding, 0.08, labelZ);
    }

    // 4. Reposition handle cluster to new top-right corner
    const handleX = maxX + padding;
    const handleZ = minZ - padding;
    if (block.handle) {
      block.handle.position.set(handleX, 0.07, handleZ);
    }
    if (block.hitBox) {
      block.hitBox.position.set(handleX, 2.5, handleZ);
    }
    // Update L-bracket vertices
    if (block.handleBracket) {
      const armLen = 2.5;
      this.setGroundLinePoints(block.handleBracket, [
        [handleX - armLen, 0.06, handleZ],
        [handleX, 0.06, handleZ],
        [handleX, 0.06, handleZ + armLen],
      ]);
    }
  }

  private moveBlock(category: string, deltaX: number, deltaZ: number): void {
    this.invalidateShadows();
    this.contactShadowsDirty = true;
    // Move all buildings and foundations in this category
    for (const building of this.buildings) {
      const project = projectOf(building);
      if (project?.category !== category) continue;
      building.position.x += deltaX;
      building.position.z += deltaZ;
      // Update project position data
      if (project.position) {
        project.position.x += deltaX;
        project.position.z += deltaZ;
      }
    }

    for (const foundation of this.foundations) {
      if (projectOf(foundation)?.category === category) {
        foundation.position.x += deltaX;
        foundation.position.z += deltaZ;
      }
    }
    for (const hitPad of this.foundationHitPads) {
      if (projectOf(hitPad)?.category === category) {
        hitPad.position.x += deltaX;
        hitPad.position.z += deltaZ;
      }
    }

    // Move foundation wireframes and building wireframes
    this.scene.traverse((obj) => {
      if ((ud(obj).isFoundation || ud(obj).isBuilding) &&
        (obj instanceof THREE.LineSegments || obj instanceof LineSegments2) &&
        projectOf(obj)?.category === category) {
        obj.position.x += deltaX;
        obj.position.z += deltaZ;
      }
    });

    // Move building labels
    for (const labelInfo of this.labels) {
      if (labelInfo.project.category === category) {
        labelInfo.label.position.x += deltaX;
        labelInfo.label.position.z += deltaZ;
        labelInfo.buildingPos.x += deltaX;
        labelInfo.buildingPos.z += deltaZ;
        labelInfo.labelPos.x += deltaX;
        labelInfo.labelPos.z += deltaZ;
      }
    }

    // Move block objects (outline, fill, category label, leader line, dot, handle)
    const block = this.blocks.get(category);
    if (block) {
      for (const obj of block.objects) {
        if (obj instanceof THREE.Line) {
          // For lines, we need to update the geometry vertices
          const positions = (obj.geometry as THREE.BufferGeometry).attributes.position;
          for (let i = 0; i < positions.count; i++) {
            positions.setX(i, positions.getX(i) + deltaX);
            positions.setZ(i, positions.getZ(i) + deltaZ);
          }
          positions.needsUpdate = true;
        } else {
          obj.position.x += deltaX;
          obj.position.z += deltaZ;
        }
      }

      // Update bounds
      block.bounds.minX += deltaX;
      block.bounds.maxX += deltaX;
      block.bounds.minZ += deltaZ;
      block.bounds.maxZ += deltaZ;
    }
  }

  /**
   * Agent-orb identity tooltip (AGT-004). Visually distinct from the building
   * tooltip via the "AGENT" kicker; shows name/type/state/project/action/tool/
   * file/age. Placed beside the orb's world position (no leader line).
   */
  private showAgentTooltip(entry: AgentOrbEntry): void {
    const info = entry.info;
    const building = this.buildingPathMap.get(entry.path);
    const project = building ? projectOf(building) : undefined;
    const state = info.state ?? 'working';
    const fileBase = info.file ? info.file.split(/[\\/]/).pop() : null;
    const age = info.lastPing ? this.formatRelativeTime(info.lastPing) : null;

    // Anchor beside the orb's current world position.
    const world = entry.orb.getWorldPosition(new THREE.Vector3());
    const screenPos = world.clone().project(this.camera);
    const onLeft = screenPos.x < 0;
    const sideDir = onLeft ? 1 : -1;

    const anchor = document.createElement('div');
    anchor.className = 'hypernovum-tooltip-anchor';
    const div = document.createElement('div');
    div.className = 'hypernovum-tooltip hypernovum-agent-tooltip';

    // Built with DOM APIs: every value here is agent- or vault-authored text.
    const typeLabel = info.agentType ? ` · ${info.agentType.toUpperCase()}` : '';
    appendDiv(div, 'tooltip-agent-kicker', `AGENT${typeLabel}`);
    const name = document.createElement('strong');
    name.textContent = info.name ?? 'Agent';
    div.appendChild(name);

    const stateRow = appendDiv(div, 'tooltip-row');
    appendSpan(stateRow, undefined, 'State:');
    stateRow.appendChild(document.createTextNode(' '));
    appendSpan(stateRow, `agent-state agent-state-${state}`, agentStateLabel(state));

    if (project) appendTooltipRow(div, 'Project:', project.title);
    if (info.action) appendTooltipRow(div, 'Action:', info.action);
    if (info.tool) appendTooltipRow(div, 'Tool:', info.tool);
    if (fileBase) appendTooltipRow(div, 'File:', fileBase);
    if (age) appendTooltipRow(div, 'Ping:', age);

    div.classList.add(onLeft ? 'hypernovum-tooltip-right' : 'hypernovum-tooltip-left');
    anchor.appendChild(div);

    this.tooltip = new CSS2DObject(anchor);
    this.tooltip.position.set(world.x + sideDir * 2.5, world.y + 1.5, world.z);
    this.scene.add(this.tooltip);
  }

  private showTooltip(
    project: ProjectData,
    position: THREE.Vector3,
    height: number,
    variant: 'building' | 'foundation' = 'building',
  ): void {
    // Built entirely with DOM APIs. This previously interpolated project.status,
    // .priority and .category into innerHTML WITHOUT escaping, so frontmatter like
    // `status: '"><img src=x onerror=…>'` executed in the tooltip.
    const body = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = project.title;
    body.appendChild(title);

    if (variant === 'foundation') {
      // Foundation plinth = the tech-stack layer. Compact panel.
      const section = appendDiv(body, 'tooltip-stack-section tooltip-stack-solo');
      appendDiv(section, 'tooltip-stack-header', 'FOUNDATION · TECH STACK');
      const list = appendDiv(section, 'tooltip-stack-list');
      if (project.stack && project.stack.length > 0) {
        for (const tech of project.stack) appendSpan(list, 'tooltip-stack-item', tech);
      } else {
        appendSpan(list, 'tooltip-stack-none', 'No stack declared');
      }
      appendTooltipRow(body, 'Files:', String(project.noteCount), 'tooltip-row tooltip-enriched');
    } else {
      // Building = project vitals (stack lives on the foundation panel)
      const statusRow = appendDiv(body, 'tooltip-row');
      appendSpan(statusRow, undefined, 'Status:');
      statusRow.appendChild(document.createTextNode(' '));
      appendSpan(statusRow, `status-${project.status}`, project.status);

      appendTooltipRow(body, 'Priority:', project.priority);
      appendTooltipRow(body, 'Category:', project.category);
      appendTooltipRow(body, 'Health:', `${project.health}%`);
      appendTooltipRow(body, 'Files:', String(project.noteCount));

      if (project.gitActivity) {
        const lastCommit = project.gitActivity.lastCommitDate
          ? this.formatRelativeTime(project.gitActivity.lastCommitDate)
          : 'none';
        const section = appendDiv(body, 'tooltip-enriched-section');
        appendTooltipRow(section, 'Git:', lastCommit, 'tooltip-row tooltip-enriched');
        appendTooltipRow(
          section,
          'Branch:',
          project.gitActivity.activeBranch || 'unknown',
          'tooltip-row tooltip-enriched',
        );
        appendTooltipRow(
          section,
          '30d commits:',
          String(project.gitActivity.commitsLast30d),
          'tooltip-row tooltip-enriched',
        );
      }

      if (project.hasMemoryContext) {
        const row = appendDiv(body, 'tooltip-row tooltip-enriched');
        appendSpan(row, undefined, 'Memory:');
        row.appendChild(document.createTextNode(' '));
        appendSpan(row, 'tooltip-memory', 'Context ready');
      }

      if (project.questions && project.questions.length > 0) {
        const row = appendDiv(body, 'tooltip-row tooltip-enriched');
        appendSpan(row, undefined, 'Quests:');
        row.appendChild(document.createTextNode(' '));
        appendSpan(row, 'tooltip-quest', `${project.questions.length} open`);
      }
    }

    // Determine which side of the screen has more space for the tooltip
    const buildingCentroid = new THREE.Vector3(position.x, height / 2, position.z);
    const screenPos = buildingCentroid.clone().project(this.camera);
    // screenPos.x: -1 (left edge) to +1 (right edge)
    const buildingOnLeft = screenPos.x < 0;

    // Anchor sits just outside the building edge; the PANEL extends away from
    // the building via CSS (absolute child of a 0×0 anchor), so it can never
    // cover the building regardless of zoom level or panel size.
    const halfW = (project.dimensions?.width ?? 3) / 2;
    const sideDir = buildingOnLeft ? 1 : -1; // direction from building toward panel
    const tooltipX = position.x + sideDir * (halfW + 5);
    const tooltipY = height + 3;
    const tooltipZ = position.z;

    const anchor = document.createElement('div');
    anchor.className = 'hypernovum-tooltip-anchor';
    const div = document.createElement('div');
    div.className = 'hypernovum-tooltip';
    while (body.firstChild) div.appendChild(body.firstChild);
    div.classList.add(buildingOnLeft ? 'hypernovum-tooltip-right' : 'hypernovum-tooltip-left');
    anchor.appendChild(div);

    this.tooltip = new CSS2DObject(anchor);
    this.tooltip.position.set(tooltipX, tooltipY, tooltipZ);
    this.scene.add(this.tooltip);

    // Leader line: straight horizontal run out from the panel edge, then
    // angled down to the building centroid.
    const leaderGroup = new THREE.Group();
    const elbowX = position.x + sideDir * (halfW + 1.0); // end of the straight run, just off the roof edge
    const targetY = variant === 'foundation' ? 0.4 : height * 0.55;

    const leaderPoints = [
      new THREE.Vector3(tooltipX, tooltipY, tooltipZ),                // panel edge (anchor)
      new THREE.Vector3(elbowX, tooltipY, tooltipZ),                  // straight-out portion
      new THREE.Vector3(position.x, targetY, position.z),             // angle down to centroid
    ];
    const leaderGeo = new THREE.BufferGeometry().setFromPoints(leaderPoints);
    const leaderMat = new THREE.LineBasicMaterial({
      color: 0x8899bb,
      transparent: true,
      opacity: 0.35,
    });
    const leaderLine = new THREE.Line(leaderGeo, leaderMat);
    leaderGroup.add(leaderLine);

    // Small dot at the building end
    const dotGeo = new THREE.CircleGeometry(0.25, 12);
    const dotMat = new THREE.MeshBasicMaterial({
      color: 0x8899bb,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.4,
    });
    const dot = new THREE.Mesh(dotGeo, dotMat);
    dot.rotation.x = -Math.PI / 2;
    dot.position.set(position.x, targetY + 0.05, position.z);
    leaderGroup.add(dot);

    this.tooltipLeader = leaderGroup;
    this.scene.add(leaderGroup);
  }

  private formatRelativeTime(epochMs: number): string {
    const diff = Date.now() - epochMs;
    if (diff < 60_000) return 'just now';
    const mins = Math.floor(diff / 60_000);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }

  /**
   * Suspend or resume the render loop.
   *
   * Without this the loop ran for the lifetime of the view: open the city once,
   * collapse the sidebar or switch to another tab, and a 60fps WebGL scene with
   * bloom kept rendering invisibly until Obsidian restarted. The plugin calls this
   * from an IntersectionObserver plus `visibilitychange`.
   */
  setRenderingEnabled(enabled: boolean): void {
    if (enabled === this.renderingEnabled) return;
    this.renderingEnabled = enabled;

    if (!enabled) {
      if (this.animationId !== null) {
        window.cancelAnimationFrame(this.animationId);
        this.animationId = null;
      }
      return;
    }

    // getDelta() would otherwise return the whole paused interval and make every
    // time-based animation jump on resume.
    this.clock.getDelta();
    this.lastFrameAt = 0; // nor should the pause count as one long frame
    if (this.animationId === null) this.animate();
  }

  /** True while the render loop is running. */
  isRenderingEnabled(): boolean {
    return this.renderingEnabled;
  }

  private animate = (): void => {
    if (!this.renderingEnabled) {
      this.animationId = null;
      return;
    }
    this.animationId = window.requestAnimationFrame(this.animate);

    // GFX-008: full rate while interacting, ~30 fps when idle, ~5 fps while
    // Obsidian is in the background. Camera motion (damping, glides) counts
    // as activity; the Auto quality probe needs every frame.
    const now = performance.now();
    const budget = minFrameInterval({
      now,
      lastActivityAt: Math.max(this.lastActivityAt, this.lastCameraMoveAt),
      // The container's own document: the city may live in a popout window.
      focused: this.container.ownerDocument.hasFocus(),
      needsFullRate: this.autoProbe !== null,
    });
    if (!shouldRenderFrame(now, this.lastRenderAt, budget)) return;
    this.lastRenderAt = now;

    const frameStart = now;
    const frameInterval = this.lastFrameAt > 0 ? frameStart - this.lastFrameAt : 0;
    if (frameInterval > 0) this.frameStats.push(frameInterval);
    this.lastFrameAt = frameStart;
    this.renderer.info.reset();
    this.updateQuality(frameStart, frameInterval);

    const elapsed = this.clock.getElapsedTime();
    const delta = this.clock.getDelta();

    // Phase driver for continuous idle motion (core rotation, glow breathing, orb
    // orbits, quest-gem bob). Frozen at 0 under prefers-reduced-motion, which
    // parks every oscillation at its base value. `elapsed` itself keeps advancing,
    // so transient effects — launch pulses, quest bursts, the completed-orb fade —
    // still run to completion.
    const motion = this.reducedMotion ? 0 : elapsed;

    // Fog marks the horizon; it must not swallow the city when zoomed far out.
    if (this.scene.fog instanceof THREE.FogExp2) {
      const distance = this.camera.position.distanceTo(this.controls.target);
      this.scene.fog.density = FOG_DENSITY * Math.min(1, FOG_FULL_DISTANCE / distance);
    }

    // Update Neural Core and Data Arteries
    if (this.neuralCore) {
      this.neuralCore.animate(motion);
    }
    if (this.arteryManager) {
      this.arteryManager.update(delta, elapsed);
      // Update Neural Core state based on artery activity
      if (this.neuralCore) {
        this.neuralCore.setState(this.arteryManager.getCityState());
      }
    }

    // Shader uniforms: time modulation around HighlightManager baselines.
    // State decisions (colors, glitch base, decay) live in the resolver —
    // this block only adds sin-wave motion and transient pulses.
    const streamingPath = this.arteryManager?.getStreamingPath() ?? null;

    // Buildings whose host tint should glow because an agent is editing them.
    const editingPaths = new Set<string>();
    for (const orb of this.agentOrbs.values()) {
      if (stateTintsHost(orb.info.state ?? '')) editingPaths.add(orb.path);
    }

    for (const entry of this.parts.values()) {
      const material = entry.shaderMaterial;
      if (!material) continue;
      material.uniforms.uTime.value = elapsed;

      const s = entry.state;
      if (s && s.glitch > 0) {
        material.uniforms.uGlitch.value = s.glitch + Math.sin(motion * s.glitchSpeed) * 0.3;
      } else {
        // Smoothly decay glitch back to 0 after a state change
        const current = material.uniforms.uGlitch.value as number;
        if (current > 0.01) {
          material.uniforms.uGlitch.value = current * 0.95;
        }
      }

      // uPulse decays each frame so glow releases when its source stops,
      // then overheat/streaming re-boost it below
      material.uniforms.uPulse.value =
        (material.uniforms.uPulse.value as number) * SceneManager.PULSE_DECAY;

      const weather = this.highlight.getWeather(entry.path);
      if (weather && weather.churnScore > 60 && !weather.hasMergeConflicts) {
        const overheatIntensity = (weather.churnScore - 60) / 40; // 0-1 for scores 60-100
        const overheatPulse = Math.sin(motion * 4 + entry.building.position.x) * 0.15 * overheatIntensity;
        material.uniforms.uPulse.value = Math.max(
          material.uniforms.uPulse.value as number,
          overheatIntensity * 0.6 + overheatPulse
        );
      }

      // Terminal pulse: active if this building is being streamed to
      if (streamingPath === entry.path) {
        material.uniforms.uPulse.value = 1.0;
      }

      // Interior-glow tint while an agent is editing this building.
      if (editingPaths.has(entry.path)) {
        material.uniforms.uPulse.value = Math.max(
          material.uniforms.uPulse.value as number,
          0.7,
        );
      }
    }

    // Agent orbs: orbit + pulse + complete-fade around their AGT-005 baselines.
    const hdr = this.hdrScale();
    for (const entry of this.agentOrbs.values()) {
      const v = entry.visual;
      const mat = entry.orb.material as THREE.MeshStandardMaterial;

      // Position: orbit while working; park at the top (subtle bob) otherwise.
      if (v.orbit) {
        const t = motion * 1.6 + entry.phase;
        entry.orb.position.set(
          Math.cos(t) * 0.9,
          entry.baseY + Math.sin(motion * 2.3 + entry.phase) * 0.12,
          Math.sin(t) * 0.9,
        );
      } else {
        entry.orb.position.set(0, entry.baseY + Math.sin(motion * 1.5 + entry.phase) * 0.06, 0);
      }

      // Pulse: modulate emissive around the published baseline.
      if (v.pulseSpeed > 0) {
        mat.emissiveIntensity = (v.emissiveBase + Math.sin(motion * v.pulseSpeed + entry.phase) * v.pulseAmplitude) * hdr;
      }

      // Complete fade: ramp opacity 1→0 over 60s, then hide the orb.
      if (v.fadeOut && entry.completeSince !== null) {
        const f = 1 - (elapsed - entry.completeSince) / 60;
        if (f <= 0) {
          entry.orb.visible = false;
        } else {
          entry.orb.visible = true;
          if (!mat.transparent) { mat.transparent = true; mat.needsUpdate = true; }
          mat.opacity = f;
        }
      }
    }

    // Conflict rings pulse — faster and brighter for high severity.
    for (const entry of this.conflictRings.values()) {
      const rm = entry.mesh.material as THREE.MeshBasicMaterial;
      const speed = entry.severity === 'high' ? 5 : 2.5;
      rm.opacity = 0.45 + 0.35 * (0.5 + 0.5 * Math.sin(motion * speed));
    }

    // Label visibility policy (INT-006) — 4Hz throttled distance culling.
    if (elapsed - this.lastLabelTick >= 0.25) {
      this.lastLabelTick = elapsed;
      this.updateLabelVisibility();
    }

    // Typed graph edges breathe + hovered-neighborhood boost (EdgeManager).
    this.edges.update(motion);

    // Quest-resolved shockwaves: expand and fade, then self-dispose
    if (this.questBursts.length > 0) {
      const alive: { mesh: THREE.Mesh; start: number }[] = [];
      for (const burst of this.questBursts) {
        const t = elapsed - burst.start;
        if (t > 1.5) {
          burst.mesh.geometry.dispose();
          (burst.mesh.material as THREE.Material).dispose();
          this.scene.remove(burst.mesh);
          continue;
        }
        const scale = 1 + t * 7;
        burst.mesh.scale.set(scale, scale, scale);
        (burst.mesh.material as THREE.MeshBasicMaterial).opacity = 0.85 * (1 - t / 1.5);
        alive.push(burst);
      }
      this.questBursts = alive;
    }

    // Quest gems: slow spin + gentle bob
    for (const gem of this.questMarkers) {
      gem.rotation.y = motion * 1.2;
      gem.position.y = (ud(gem).baseY as number) +
        Math.sin(motion * 2 + (ud(gem).bobPhase as number)) * 0.15;
    }

    this.keepMarkersReadable();

    // Pulse critical-priority warning beacons (slow aircraft-light blink)
    if (this.roofBeacons.length > 0) {
      const blink = (Math.sin(motion * 2.4) + 1) / 2;
      const intensity = (0.3 + blink * 2.0) * this.hdrScale();
      for (const beacon of this.roofBeacons) {
        (beacon.material as THREE.MeshStandardMaterial).emissiveIntensity = intensity;
      }
    }

    // Standard-material emissives: sin-wave around resolver baselines.
    // Hover/move/dim states arrive with pulseAmplitude 0, so no skip lists.
    for (const entry of this.parts.values()) {
      if (entry.shaderMaterial) continue;
      if (this.launchEffects.has(entry.building)) continue;
      const s = entry.state;
      if (!s) continue;
      const mat = entry.building.material as THREE.MeshStandardMaterial;
      mat.emissiveIntensity = s.pulseAmplitude > 0
        ? s.emissiveBase + Math.sin(motion * s.pulseSpeed) * s.pulseAmplitude
        : s.emissiveBase;
    }

    // Process launch effects (dramatic pulse when launching Claude)
    const launchNow = performance.now();
    for (const [building, effect] of this.launchEffects) {
      const age = launchNow - effect.startTime;
      const progress = age / effect.duration;

      if (progress >= 1.0) {
        // Effect complete, remove
        this.launchEffects.delete(building);
      } else {
        // Apply dramatic launch effect
        const mat = building.material as THREE.MeshStandardMaterial;
        if (mat.emissiveIntensity !== undefined) {
          // Bright flash that fades
          const flash = Math.sin(progress * Math.PI) * 2.0;
          const pulse = Math.sin(progress * Math.PI * 6) * 0.5;
          mat.emissiveIntensity = 0.5 + flash + pulse;

          // Scale pulse for drama
          const scalePulse = 1.0 + Math.sin(progress * Math.PI * 4) * 0.05;
          building.scale.setScalar(scalePulse);
        }
      }
    }

    // Animate drag handles - gentle idle pulse
    for (const handle of this.dragHandles) {
      if (handle === this.hoveredHandle) continue; // Keep hover bright
      const mat = handle.material as THREE.MeshStandardMaterial;
      mat.emissiveIntensity = 0.25 + Math.sin(motion * 2 + handle.position.x * 0.5) * 0.15;
    }

    // Animate edge glow for blocked buildings — tracked array, NOT a
    // full-scene traverse (that walked every object in the graph per frame).
    // Suppressed while the building is dimmed (resolver sets edgeGlowPulse).
    for (const glow of this.blockedEdgeGlows) {
      const path = projectOf(glow)?.path;
      const s = path ? this.parts.get(path)?.state : undefined;
      if (s && !s.edgeGlowPulse) continue;
      const mat = glow.material as THREE.LineBasicMaterial;
      mat.opacity = 0.4 + Math.sin(motion * 4) * 0.25;
    }

    // Clamp pan target so camera can't drift into the void
    const t = this.controls.target;
    const b = this.cityBounds;
    const dx = t.x - b.centerX;
    const dz = t.z - b.centerZ;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist > b.radius) {
      const scale = b.radius / dist;
      t.x = b.centerX + dx * scale;
      t.z = b.centerZ + dz * scale;
    }

    this.controls.update();

    if (this.contactShadowsDirty) this.syncContactShadows();

    // Render with composer (bloom) or direct renderer
    this.renderFrame();

    // Labels always render last (on top, not affected by bloom)
    this.labelRenderer.render(this.scene, this.camera);

    this.cpuStats.push(performance.now() - frameStart);
    if (this.perfOverlay && frameStart - this.lastPerfPaint > 500) {
      this.lastPerfPaint = frameStart;
      this.paintPerfOverlay();
    }
  };

  /** Active graphics tier, or null when the host doesn't use tiers (GFX-009). */
  getQualityTier(): QualityTier | null {
    return this.tier;
  }

  private updateTierLabel(): void {
    if (!this.qualitySetting || !this.tier) { this.tierLabel = null; return; }
    const probing = this.qualitySetting === 'auto' && !this.autoProbeDone;
    this.tierLabel = this.qualitySetting === 'auto'
      ? `auto ${probing ? '(probing) ' : ''}→ ${this.tier}`
      : this.tier;
  }

  /** Per-frame quality bookkeeping: Auto probe, adaptive resolution, DPR changes. */
  private updateQuality(now: number, frameInterval: number): void {
    const probe = this.autoProbe;
    if (probe && now >= probe.startAt) {
      // A covered or minimized window is throttled to about one frame a second.
      // That says nothing about the graphics card, so those frames don't count.
      if (frameInterval > 0 && frameInterval < 400) probe.stats.push(frameInterval);
      if (now - probe.startAt >= AUTO_PROBE_MS && probe.stats.count >= AUTO_PROBE_MIN_SAMPLES) {
        const picked = pickAutoTier(probe.stats.median());
        debugLog('Auto quality probe', { medianMs: probe.stats.median(), picked });
        this.autoProbe = null;
        this.autoProbeDone = true;
        if (picked !== this.tier) this.applyQualityTier(picked);
        else this.updateTierLabel();
      }
    }

    if (this.qualitySetting && frameInterval > 0) {
      const changed = this.adaptive.update(frameInterval, now - this.lastCameraMoveAt);
      if (changed !== null) this.applyPixelRatio();
    }

    // Moving the window to a monitor with another scale changes the DPR
    // without resizing the container, so poll it (cheaply) once a second.
    if (now - this.lastDprCheck > 1000) {
      this.lastDprCheck = now;
      if (window.devicePixelRatio !== this.lastDevicePixelRatio) {
        this.lastDevicePixelRatio = window.devicePixelRatio;
        this.applyPixelRatio();
      }
    }
  }

  /** Renderer + composer pixel ratio from the DPR, the tier cap and the adaptive scale. */
  private applyPixelRatio(): void {
    const pr = effectivePixelRatio(window.devicePixelRatio, this.tierConfig.pixelRatioCap, this.adaptive.scale);
    if (Math.abs(pr - this.renderer.getPixelRatio()) < 1e-3) return;
    this.renderer.setPixelRatio(pr);
    if (this.composer) {
      this.composer.setPixelRatio(pr);
      this.composer.setSize(this.container.clientWidth, this.container.clientHeight);
    }
  }

  /**
   * Switch graphics tier at runtime (GFX-009) — used when the Auto probe
   * settles. Pixel ratio, MSAA, bloom resolution, shadows and reflections
   * change in place; wide lines need new geometry, so the host is asked to
   * rebuild.
   */
  private applyQualityTier(tier: QualityTier): void {
    const prev = this.tierConfig;
    const cfg = TIER_CONFIG[tier];
    const bloomWasActive = this.bloomActive();
    const shadowsWereActive = this.shadowsActive();
    this.tier = tier;
    this.tierConfig = cfg;
    this.updateTierLabel();

    this.applyPixelRatio();

    if (this.composer) {
      const caps = this.renderer.capabilities;
      const samples = caps.isWebGL2 ? Math.min(cfg.msaaSamples, caps.maxSamples) : 0;
      if (this.composer.renderTarget2.samples !== samples) {
        // Releasing the target makes three re-create it with the new count.
        this.composer.renderTarget2.dispose();
        this.composer.renderTarget2.samples = samples;
      }
      this.bloomScale = cfg.bloom === 'half' ? 0.5 : 1;
      if (this.bloomPass) this.bloomPass.scale = this.bloomScale;
      this.composer.setSize(this.container.clientWidth, this.container.clientHeight);
    }
    this.msaaSamples = cfg.msaaSamples;

    const shadowsOn = this.shadowsActive();
    if (shadowsOn !== shadowsWereActive) {
      this.renderer.shadowMap.enabled = shadowsOn;
      // Shadow support is compiled into each program: rebuild them.
      this.scene.traverse((obj) => {
        const mat = (obj as THREE.Mesh).material;
        if (!mat) return;
        for (const m of Array.isArray(mat) ? mat : [mat]) m.needsUpdate = true;
      });
    }
    if (cfg.shadowMapSize !== prev.shadowMapSize) {
      this.keyLight.shadow.mapSize.set(cfg.shadowMapSize, cfg.shadowMapSize);
      this.keyLight.shadow.map?.dispose();
      this.keyLight.shadow.map = null;
    }
    this.invalidateShadows();

    const bloomOn = this.bloomActive();
    this.reflections = cfg.reflections;
    for (const entry of this.parts.values()) {
      const u = entry.shaderMaterial?.uniforms;
      if (!u) continue;
      if (u.uReflect) u.uReflect.value = cfg.reflections ? SceneManager.REFLECTION_STRENGTH : 0;
      if (bloomOn !== bloomWasActive && u.uEmissive) u.uEmissive.value = bloomOn ? SceneManager.HDR_WINDOWS : 1;
    }
    if (bloomOn !== bloomWasActive) {
      for (const entry of this.agentOrbs.values()) this.applyOrbState(entry);
    }

    if (cfg.wideLines !== this.wideLines) {
      this.wideLines = cfg.wideLines;
      this.onRequestRebuild?.();
    }
  }

  /** Current frame-timing and renderer numbers (overlay, QA scripts, Auto tier). */
  getPerfSnapshot(): PerfSnapshot {
    const frameMs = this.frameStats.median();
    return {
      frameMs,
      frameP90Ms: this.frameStats.quantile(0.9),
      cpuMs: this.cpuStats.median(),
      fps: frameMs > 0 ? 1000 / frameMs : 0,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      pixelRatio: this.renderer.getPixelRatio(),
      tier: this.tierLabel,
    };
  }

  /**
   * Debug overlay with frame ms, draw calls, triangles and pixel ratio. Off by
   * default; hosts toggle it (the plugin has a command for it).
   */
  setPerfOverlay(enabled: boolean): void {
    if (enabled && !this.perfOverlay) {
      this.perfOverlay = appendDiv(this.container, 'hypernovum-perf-overlay');
      this.lastPerfPaint = 0;
    } else if (!enabled && this.perfOverlay) {
      this.perfOverlay.remove();
      this.perfOverlay = null;
    }
  }

  isPerfOverlayEnabled(): boolean {
    return this.perfOverlay !== null;
  }

  private paintPerfOverlay(): void {
    const el = this.perfOverlay;
    if (!el) return;
    const lines = formatPerfSnapshot(this.getPerfSnapshot());
    while (el.childElementCount < lines.length) appendDiv(el);
    lines.forEach((text, i) => { el.children[i].textContent = text; });
  }

  private onResize(): void {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    // A hidden tab measures 0×0. Keep the last size; showing it again resizes.
    if (width === 0 || height === 0) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.labelRenderer.setSize(width, height);
    this.lineResolution.set(width, height);

    // Resize composer if bloom is enabled
    if (this.composer) {
      this.composer.setSize(width, height);
    }
    if (this.bloomPass) {
      this.bloomPass.resolution.set(width, height);
    }
  }

  dispose(): void {
    this.cameraGlide++;
    if (this.animationId !== null) window.cancelAnimationFrame(this.animationId);
    this.resizeObserver.disconnect();
    this.removeWindowFocusListener?.();
    this.controls.dispose();
    this.highlight.dispose();
    if (this.composer) {
      this.composer.dispose();
    }
    // Cleanup Neural Core hit sphere
    if (this.coreHitSphere) {
      this.scene.remove(this.coreHitSphere);
      this.coreHitSphere.geometry.dispose();
      (this.coreHitSphere.material as THREE.Material).dispose();
      this.coreHitSphere = null;
    }
    // Cleanup Neural Core and Artery Manager
    if (this.neuralCore) {
      this.scene.remove(this.neuralCore);
      this.neuralCore.dispose();
      this.neuralCore = null;
    }
    if (this.arteryManager) {
      this.arteryManager.dispose();
      this.arteryManager = null;
    }
    this.renderer.dispose();
    // dispose() frees three's GPU resources but leaves the context itself alive
    // until GC — and every settings change reloads the view, stacking up
    // contexts. Lose it explicitly so a closed view holds none (GL-001).
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
    this.labelRenderer.domElement.remove();
    this.setPerfOverlay(false);
  }

  getScene(): THREE.Scene { return this.scene; }
  getCamera(): THREE.PerspectiveCamera { return this.camera; }
  getCanvas(): HTMLCanvasElement { return this.renderer.domElement; }

  resetCamera(): void {
    this.fitCameraToCity(this.buildings.flatMap(b => projectOf(b) ?? []));
    this.store?.getState().select(null);
  }

  /**
   * Capture the current 3D frame as a PNG data URL. Renders a fresh frame
   * synchronously before reading pixels (drawing buffer is not preserved).
   * HUD overlays and CSS2D labels are DOM, so the capture is a clean render.
   */
  captureSnapshot(): string {
    this.renderFrame();
    return this.renderer.domElement.toDataURL('image/png');
  }

  focusOnPosition(position: { x: number; y: number; z: number }): void {
    // Aim partway up, from low enough that a tall tower fits with its mast.
    const target = new THREE.Vector3(position.x, 6, position.z);
    this.glideCamera(target.clone().add(new THREE.Vector3(0, 30, 38)), target, 700);
  }

  /** Smoothly animate camera back to default overhead position */
  animateCameraToDefault(duration = 1000): void {
    const projects = this.buildings.map(b => projectOf(b)).filter(Boolean) as ProjectData[];
    const pose = this.overviewPose(projects);
    if (pose) this.glideCamera(pose.position, pose.target, duration);
  }

  /** Ease the camera to a pose. A newer glide, or the user taking the controls, ends it. */
  private glideCamera(position: THREE.Vector3, target: THREE.Vector3, duration: number): void {
    const glide = ++this.cameraGlide;
    const startPos = this.camera.position.clone();
    const startTarget = this.controls.target.clone();
    const startTime = performance.now();
    const animate = () => {
      if (glide !== this.cameraGlide) return;
      const t = Math.min((performance.now() - startTime) / duration, 1);
      const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      this.camera.position.lerpVectors(startPos, position, ease);
      this.controls.target.lerpVectors(startTarget, target, ease);
      this.controls.update();
      if (t < 1) window.requestAnimationFrame(animate);
    };
    window.requestAnimationFrame(animate);
  }

  /** Position the Neural Core at the center of the city (origin) */
  private positionNeuralCore(projects: ProjectData[]): void {
    if (!this.neuralCore || projects.length === 0) return;

    this.neuralCore.position.set(0, 25, 0);

    // Keep hit sphere in sync
    if (this.coreHitSphere) {
      this.coreHitSphere.position.copy(this.neuralCore.position);
    }
  }

  /** Trigger a data flow animation from Neural Core to a building */
  triggerFlow(projectPath: string): void {
    if (!this.neuralCore || !this.arteryManager) return;

    const building = this.buildingPathMap.get(projectPath);
    if (!building) return;

    const project = projectOf(building) as ProjectData;
    if (!project || !project.dimensions) return;

    this.arteryManager.spawnArtery(
      this.neuralCore,
      building.position.clone(),
      projectPath,
      project.dimensions.height + 0.8 // Account for foundation
    );
  }

  /** Trigger a dramatic launch effect on a building (for terminal launch) */
  triggerLaunchEffect(projectPath: string): void {
    const building = this.buildingPathMap.get(projectPath);
    if (!building) return;

    // Start tracking this building for the launch effect
    this.launchEffects.set(building, {
      startTime: performance.now(),
      duration: 1500, // 1.5 second effect
    });

    // Also trigger the data flow
    this.triggerFlow(projectPath);

    debugLog('Launch effect triggered for:', projectPath);
  }

  /** Start continuous streaming to a project (for Claude Code activity) */
  startStreaming(projectPath: string): void {
    if (!this.neuralCore || !this.arteryManager) return;

    const building = this.buildingPathMap.get(projectPath);
    if (!building) {
      debugLog('No building found for path:', projectPath);
      return;
    }

    const project = projectOf(building) as ProjectData;
    if (!project || !project.dimensions) return;

    debugLog('Starting stream to:', project.title);

    this.arteryManager.startStream(
      this.neuralCore,
      building.position.clone(),
      projectPath,
      project.dimensions.height + 0.8
    );
  }

  /** Stop continuous streaming */
  stopStreaming(): void {
    if (!this.arteryManager) return;

    debugLog('Stopping stream');
    this.arteryManager.stopStream();
  }

  /** Check if currently streaming */
  isStreaming(): boolean {
    return this.arteryManager?.getIsStreaming() ?? false;
  }

  /** Find a project by partial name match (for fuzzy matching from Claude status) */
  findProjectByName(name: string): ProjectData | null {
    const lowerName = name.toLowerCase();

    // First try exact match on title
    for (const building of this.buildingPathMap.values()) {
      const project = projectOf(building) as ProjectData;
      if (project.title.toLowerCase() === lowerName) {
        return project;
      }
    }

    // Then try partial match
    for (const building of this.buildingPathMap.values()) {
      const project = projectOf(building) as ProjectData;
      if (project.title.toLowerCase().includes(lowerName) ||
        lowerName.includes(project.title.toLowerCase())) {
        return project;
      }
    }

    // Try matching on path
    for (const [path, building] of this.buildingPathMap) {
      const project = projectOf(building) as ProjectData;
      if (path.toLowerCase().includes(lowerName)) {
        return project;
      }
    }

    // Try matching on projectDir folder name
    for (const building of this.buildingPathMap.values()) {
      const project = projectOf(building) as ProjectData;
      if (project.projectDir) {
        const dirName = project.projectDir.split(/[/\\]/).pop()?.toLowerCase();
        if (dirName && (dirName.includes(lowerName) || lowerName.includes(dirName))) {
          return project;
        }
      }
    }

    return null;
  }

  /**
   * Apply git-weather data to a building's visual state.
   * Maps weather metrics to shader uniforms and material properties:
   *  - Merge conflicts → glitch effect (vertex displacement + chromatic aberration)
   *  - High churn → overheat glow (boosted emissive, warm color shift)
   *  - Stale branches → decay dithering
   *  - Active commits → trigger data artery flow
   */
  applyWeather(projectPath: string, weather: WeatherData): void {
    // Visual mapping (glitch, decay, lit windows, emissive shifts) is
    // resolved and applied by HighlightManager
    this.highlight.setWeather(projectPath, weather);

    // Active commits in last 7 days → trigger a data flow
    if (weather.commitsLast7d > 0 && weather.lastCommitDate > 0) {
      const hoursSinceCommit = (Date.now() - weather.lastCommitDate) / (1000 * 60 * 60);
      if (hoursSinceCommit < 24) {
        this.triggerFlow(projectPath);
      }
    }
  }

  /**
   * Paths considered connected to the current selection (edge neighbors).
   * The view recomputes this from visible edges on selection change.
   */
  setConnectedPaths(paths: Set<string>): void {
    this.highlight.setConnectedPaths(paths);
  }

  /** Remove weather data for a project (e.g. when project is removed) */
  clearWeather(projectPath: string): void {
    this.highlight.setWeather(projectPath, null);
  }

  /** Clear all weather data */
  clearAllWeather(): void {
    this.highlight.clearAllWeather();
  }
}
