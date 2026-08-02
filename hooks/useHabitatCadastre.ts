/**
 * Habitat cadastre — two-layer rendering:
 * Layer 1: lite plot metadata for entire quartier (no geometry)
 * Layer 2: viewport bbox geometry + progressive GPU/native draw (max ~400 polygons)
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { InteractionManager } from "react-native";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Region } from "react-native-maps";
import { habitatApi } from "../services/habitatApi";
import type {
  HabitatPlot,
  HabitatPlan,
  HabitatSector,
  HabitatSubSector,
  HabitatMapViewLevel,
} from "../types/habitat";
import {
  bboxFromRegion,
  cadastreMapTier,
  computeViewportHash,
  viewLevelFromZoom,
  zoomFromRegion,
} from "../utils/habitatGeo";
import {
  regionForHabitatPlan,
  regionForHabitatSector,
  regionForSectorAndPlots,
  regionForPlotCentroids,
  fitMapToHabitatPlots,
  focusMapOnSelectedPlot,
  animateHabitatMapToRegion,
  animateHabitatMapToRegionWithRetry,
  flyMapToQuartier,
  HABITAT_MAP_FLY_MS,
  HABITAT_MAP_ZONE_FLY_MS,
  HABITAT_MAP_ADJUST_MS,
  resolveMapInstance,
  type HabitatMapRef,
} from "../utils/habitatMapFit";
import type { LatLng as BoundaryLatLng } from "../types/habitat";
import { useDebouncedValue } from "./useDebouncedValue";
import { habitatPlanColor } from "../utils/habitatMapTheme";
import {
  buildPlotShapeDescriptors,
  getPlotRings,
  hasStoredPlotGeometry,
  ingestPlotGeometryBatch,
  enrichPlotFromGeometryCache,
} from "../utils/habitatPlotGeometryCache";
import {
  MAX_PLOTS_DRAWN,
  MAX_PLOT_NUMBER_LABELS,
} from "../utils/habitatMapLimits";
import {
  capPlotShapesForSector,
  mergePlotIntoList,
  selectPlotsToDraw,
} from "../utils/habitatViewportPlots";
import { CadastrePerfTrace } from "../utils/habitatCadastrePerf";
import {
  isPlotRenderingHandledExternally,
  isCadastreGpuMapActive,
} from "../utils/habitatCadastreRenderer";
import { USE_HABITAT_RASTER_OVERLAY } from "../utils/habitatRasterOverlay";
import { prefetchSectorRasterTiles } from "../utils/habitatRasterPrefetch";
import {
  MAX_NATIVE_MAP_CHILDREN_SECTOR,
  MIN_ZOOM_SECTOR_PLOT_GEOM,
} from "../utils/habitatMapLimits";
import {
  fetchSectorViewportGeometry,
  scheduleProgressiveReveal,
  MIN_SECTOR_VIEWPORT_ZOOM,
  PLOT_SHAPE_CHUNK_SIZE,
} from "../utils/habitatSectorViewportGeometry";

import {
  CADASTRE_LOG,
  devCadastreLog as devLog,
  logCadastreQuartierFetchStart,
  logCadastreQuartierPlotsLoaded,
  logCadastreZoneSelected,
  logPlotClickDetails,
} from "./habitatCadastreLog";

export { CADASTRE_LOG };

/** Default zone shown when opening the map with no cadastre filter applied. */
export const SHOWCASE_PLAN_CODE = "TEV";

/** Filter sheet — same counts, easy to spot in Metro. */
export function logFilterCadastreApply(
  zone: { id: number; name: string } | null,
  quartier: { id: number; name: string } | null,
  plotStats?: {
    foundInDb: number;
    loaded: number;
    drawnOnMap: number;
    withGeometry: number;
  }
) {
  devLog(
    `${CADASTRE_LOG} [Filter]`,
    quartier
      ? `Quartier "${quartier.name}" (id ${quartier.id})`
      : zone
        ? `Zone "${zone.name}" (id ${zone.id})`
        : "Clear",
    {
      zone,
      quartier,
      plotCountForThisQuartier: plotStats ?? "— pick a quartier to load plots —"
    }
  );
}

function logCadastreSelection(payload: {
  event: string;
  plan?: HabitatPlan | null;
  sector?: HabitatSector | null;
  sectorCountInPlan?: number;
  plotsLoaded?: number;
  plotsTotalInDb?: number;
  plotsTruncated?: boolean;
  plotsWithGeometry?: number;
  viewportPlots?: number;
}) {
  const zone = payload.plan
    ? {
        id: payload.plan.id,
        code: payload.plan.code,
        name: payload.plan.name_ar || payload.plan.name
      }
    : null;
  const quartier = payload.sector
    ? {
        id: payload.sector.id,
        plan_id: payload.sector.plan_id,
        name: payload.sector.name_ar || payload.sector.name
      }
    : null;

  devLog(CADASTRE_LOG, payload.event, {
    zone,
    quartier,
    sectorsInZone: payload.sectorCountInPlan ?? null,
    plots: {
      loadedForQuartier: payload.plotsLoaded ?? null,
      totalInDatabase: payload.plotsTotalInDb ?? null,
      truncated: payload.plotsTruncated ?? null,
      withRenderableGeometry: payload.plotsWithGeometry ?? null,
      viewportOnly: payload.viewportPlots ?? null
    }
  });
}

/** Stable fallbacks — `data ?? []` creates a new array every render and retriggers effects. */
const EMPTY_PLANS: HabitatPlan[] = [];
const EMPTY_SECTORS: HabitatSector[] = [];
const EMPTY_SUB_SECTORS: HabitatSubSector[] = [];

// Canonical Nouakchott view — the map ALWAYS opens here by default.
const NOUAKCHOTT_REGION: Region = {
  latitude: 18.0858,
  longitude: -15.9785,
  latitudeDelta: 0.08,
  longitudeDelta: 0.08,
};

export function planColor(plan: HabitatPlan): string {
  return habitatPlanColor(plan);
}

/** Debounce for plot viewport fetches only. */
const VIEWPORT_DEBOUNCE_MS = 400;
const SECTOR_PLOTS_STALE_MS = 10 * 60 * 1000;

type MapRef = React.RefObject<HabitatMapRef | null>;

type DistrictFallback = { name: string; coordinates: BoundaryLatLng[] };

async function fetchSectorPlotsCached(
  sectorId: number,
  queryClient: QueryClient,
): Promise<{
  plots: HabitatPlot[];
  total: number;
  truncated: boolean;
  fetchPath: string;
}> {
  // LRU quartier cache: a recently visited quartier resolves instantly from
  // the React Query cache with zero network requests; it refetches only
  // after SECTOR_PLOTS_STALE_MS.
  return queryClient.fetchQuery({
    queryKey: ["habitatSectorPlots", sectorId],
    queryFn: () => habitatApi.getAllPlotsForSector(sectorId),
    staleTime: SECTOR_PLOTS_STALE_MS,
    gcTime: SECTOR_PLOTS_STALE_MS,
  });
}

function buildSectorPlotShapes(plots: HabitatPlot[]) {
  const shapes = buildPlotShapeDescriptors(plots);
  if (plots.length <= MAX_PLOT_NUMBER_LABELS) return shapes;
  return shapes.map((shape) => ({ ...shape, labelAt: null }));
}

async function resolveSector(
  sectorId: number,
  planId: number | null,
  sectors: HabitatSector[],
  plans: HabitatPlan[],
  queryClient?: QueryClient,
): Promise<{ sector: HabitatSector; planId: number } | null> {
  let sector =
    sectors.find((s) => s.id === sectorId) ??
    undefined;
  let pid = sector?.plan_id ?? planId;

  const pickFromList = (list: HabitatSector[] | undefined) => {
    const found = list?.find((s) => s.id === sectorId);
    if (found) {
      sector = found;
      pid = found.plan_id;
      return true;
    }
    return false;
  };

  if (!sector && pid != null) {
    pickFromList(queryClient?.getQueryData<HabitatSector[]>(["habitatSectors", pid]));
  }

  const needsFullRecord =
    sector != null &&
    (sector.bounds_geojson == null ||
      (typeof sector.bounds_geojson === "object" &&
        Object.keys(sector.bounds_geojson as object).length === 0));

  if ((!sector || needsFullRecord) && pid != null) {
    if (!pickFromList(queryClient?.getQueryData(["habitatSectors", pid]))) {
      const list = await habitatApi.getSectors(pid);
      queryClient?.setQueryData(["habitatSectors", pid], list);
      pickFromList(list);
    }
  }

  if (!sector && planId != null) {
    pickFromList(queryClient?.getQueryData(["habitatSectors", planId]));
  }

  if (!sector) {
    for (const p of plans) {
      if (pickFromList(queryClient?.getQueryData(["habitatSectors", p.id]))) {
        break;
      }
      const list = await habitatApi.getSectors(p.id);
      queryClient?.setQueryData(["habitatSectors", p.id], list);
      if (pickFromList(list)) {
        break;
      }
    }
  }

  if (!sector || pid == null) return null;
  return { sector, planId: pid };
}

function regionMovedEnough(prev: Region | null, next: Region): boolean {
  if (!prev) return true;
  const latMove = Math.abs(prev.latitude - next.latitude);
  const lngMove = Math.abs(prev.longitude - next.longitude);
  const zoomMove =
    Math.abs(prev.latitudeDelta - next.latitudeDelta) +
    Math.abs(prev.longitudeDelta - next.longitudeDelta);
  return latMove > 0.0008 || lngMove > 0.0008 || zoomMove > 0.002;
}

export type ShowcaseCadastreApi = {
  selectedPlanId: number | null;
  plans: HabitatPlan[];
  sectors: HabitatSector[];
  applyPlanFilter: (
    planId: number,
    mapRef: MapRef,
    districtFallback?: DistrictFallback[]
  ) => Promise<void>;
  applyCadastreFilter: (
    planId: number,
    sectorId: number,
    mapRef: MapRef,
    districtFallback?: DistrictFallback[]
  ) => Promise<void>;
};

/** Zoom to showcase zone + auto-load first quartier when map opens with no filter. */
export async function showcaseCadastreOnMapOpen(
  cadastre: ShowcaseCadastreApi,
  mapRef: MapRef,
  districtFallback: DistrictFallback[] = []
): Promise<void> {
  // TEMPORARY DIAGNOSTIC — crash bisection, revert once sector 123 crash is
  // root-caused. Disables auto-opening sector 123 so a different quartier
  // can be picked manually from the filter sheet to test.
  if (__DEV__) return;
  if (cadastre.selectedPlanId != null) return;

  const run = async (): Promise<boolean> => {
    if (!mapRef.current) return false;

    let planList = cadastre.plans;
    if (planList.length === 0) {
      try {
        planList = await habitatApi.getPlans();
      } catch {
        return false;
      }
    }
    if (planList.length === 0) return false;

    const plan =
      planList.find((p) => p.code === SHOWCASE_PLAN_CODE) ?? planList[0];

    devLog(CADASTRE_LOG, "auto-showcase: zone + first quartier", {
      plan: plan.code,
    });
    await cadastre.applyPlanFilter(plan.id, mapRef, districtFallback);
    return true;
  };

  for (const delayMs of [0, 180, 400]) {
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    if (await run()) return;
  }
}

export function useHabitatCadastre() {
  const queryClient = useQueryClient();
  const [region, setRegion] = useState<Region>(NOUAKCHOTT_REGION);
  const debouncedRegion = useDebouncedValue(region, VIEWPORT_DEBOUNCE_MS);
  const [selectedPlanId, setSelectedPlanId] = useState<number | null>(null);
  const [selectedSectorId, setSelectedSectorId] = useState<number | null>(null);
  const [selectedSubSectorId, setSelectedSubSectorId] = useState<number | null>(null);
  const [pinnedSubSector, setPinnedSubSector] = useState<HabitatSubSector | null>(null);
  const [selectedPlot, setSelectedPlot] = useState<HabitatPlot | null>(null);
  const [sectorPlots, setSectorPlots] = useState<HabitatPlot[]>([]);
  const [viewportPlots, setViewportPlots] = useState<HabitatPlot[]>([]);
  const [pinnedSector, setPinnedSector] = useState<HabitatSector | null>(null);
  const [loadingPlots, setLoadingPlots] = useState(false);
  const [mapNavigating, setMapNavigating] = useState(false);
  const [plotsTruncated, setPlotsTruncated] = useState(false);
  const [sectorPlotTotal, setSectorPlotTotal] = useState(0);
  const [plotGeometryRevision, setPlotGeometryRevision] = useState(0);
  const [plotsGeometryReady, setPlotsGeometryReady] = useState(false);
  const [sectorMetadataReady, setSectorMetadataReady] = useState(false);
  const [revealedPlotShapeCount, setRevealedPlotShapeCount] = useState(0);
  const [loadingViewportGeometry, setLoadingViewportGeometry] = useState(false);

  const viewportGen = useRef(0);
  const applyGen = useRef(0);
  const plotViewportGen = useRef(0);
  const sectorViewportGen = useRef(0);
  /** Guards against a stale plot search resolving after a newer one. */
  const searchGen = useRef(0);
  const plotBboxAbort = useRef<AbortController | null>(null);
  const lastPlotFetchRegion = useRef<Region | null>(null);
  /** Sector id whose progressive reveal already ran once (legacy fallback only). */
  const revealedSectorRef = useRef<number | null>(null);
  /** Last count actually applied to the map — staged reveals resume from here. */
  const revealedCountRef = useRef(0);
  /** Quartier whose geometry one-shot load already ran (reset on switch/clear). */
  const sectorGeometryLoadedRef = useRef<number | null>(null);
  const lastPlotViewportHash = useRef("");
  const lastSectorViewportHash = useRef("");

  const zoom = zoomFromRegion(debouncedRegion.longitudeDelta);
  const viewLevel = viewLevelFromZoom(zoom);

  const plansQuery = useQuery({
    queryKey: ["habitatPlans"],
    queryFn: () => habitatApi.getPlans(),
    staleTime: 60 * 60 * 1000,
    retry: 2
  });

  const plans = plansQuery.data ?? EMPTY_PLANS;

  /** Filter sheet quartier list for the selected zone only. */
  const filterSectorsQuery = useQuery({
    queryKey: ["habitatSectors", selectedPlanId],
    queryFn: () => habitatApi.getSectors(selectedPlanId!),
    staleTime: 30 * 60 * 1000,
    enabled: selectedPlanId != null,
  });

  const sectors = filterSectorsQuery.data ?? EMPTY_SECTORS;
  const sectorsLoading = filterSectorsQuery.isLoading;

  /**
   * Sub-sectors ("Ilot" subdivisions) for the pinned quartier — only some
   * sectors have any (see habitat_sub_sectors backend note); when a sector
   * has none, effectiveViewLevel below falls straight through to plots.
   */
  const subSectorsQuery = useQuery({
    queryKey: ["habitatSubSectors", selectedSectorId],
    queryFn: () => habitatApi.getSubSectors(selectedSectorId!),
    staleTime: 30 * 60 * 1000,
    enabled: selectedSectorId != null,
  });
  const subSectors = subSectorsQuery.data ?? EMPTY_SUB_SECTORS;
  const subSectorsLoading = subSectorsQuery.isLoading;

  /** Sectors for map layers — pinned quartier, or zone quartier outlines when zone only. */
  const mapSectors = useMemo(() => {
    if (pinnedSector) return [pinnedSector];
    if (selectedSectorId != null) {
      const fromFilter = sectors.find((s) => s.id === selectedSectorId);
      return fromFilter ? [fromFilter] : [];
    }
    if (selectedPlanId != null) {
      return sectors.filter((s) => s.plan_id === selectedPlanId);
    }
    return [];
  }, [pinnedSector, selectedSectorId, selectedPlanId, sectors]);

  const mapTier = cadastreMapTier(zoom);

  /** Ensure pinned quartier record exists when filter restored with only an id. */
  useEffect(() => {
    if (selectedSectorId == null) return;
    if (pinnedSector?.id === selectedSectorId) return;

    let cancelled = false;
    void resolveSector(
      selectedSectorId,
      selectedPlanId,
      mapSectors,
      plans,
      queryClient,
    ).then((resolved) => {
      if (cancelled || !resolved) return;
      setPinnedSector(resolved.sector);
    });

    return () => {
      cancelled = true;
    };
  }, [selectedSectorId, selectedPlanId, pinnedSector?.id, mapSectors, plans, queryClient]);

  useEffect(() => {
    const list = plansQuery.data;
    if (!list?.length) return;
    const plan = list.find((p) => p.code === SHOWCASE_PLAN_CODE) ?? list[0];
    void queryClient.prefetchQuery({
      queryKey: ["habitatSectors", plan.id],
      queryFn: () => habitatApi.getSectors(plan.id),
      staleTime: 30 * 60 * 1000
    });
  }, [plansQuery.data, queryClient]);

  /** Drop browse-mode viewport plots when zooming out (quartier data stays in memory). */
  useEffect(() => {
    const z = zoomFromRegion(region.longitudeDelta);
    if (selectedSectorId != null) return;
    if (z >= 17) return;
    plotBboxAbort.current?.abort();
    lastPlotFetchRegion.current = null;
    lastPlotViewportHash.current = "";
    setViewportPlots((prev) => (prev.length === 0 ? prev : []));
  }, [region.longitudeDelta, region.latitudeDelta, selectedSectorId]);

  /**
   * Browse-mode viewport plots fetch when zoomed in (no quartier pinned).
   */
  useEffect(() => {
    const gen = ++plotViewportGen.current;
    plotBboxAbort.current?.abort();
    const ac = new AbortController();
    plotBboxAbort.current = ac;

    const z = zoomFromRegion(debouncedRegion.longitudeDelta);
    const bbox = bboxFromRegion(debouncedRegion);
    const canFetchPlots = z >= 17;

    if (!canFetchPlots) {
      if (selectedSectorId == null) {
        setViewportPlots((prev) => (prev.length === 0 ? prev : []));
        setPlotsTruncated(false);
      }
      return;
    }

    if (selectedSectorId != null) {
      return;
    }

    if (!regionMovedEnough(lastPlotFetchRegion.current, debouncedRegion)) {
      return;
    }

    const plotHash = computeViewportHash(debouncedRegion);
    if (plotHash === lastPlotViewportHash.current) {
      return;
    }

    devLog(CADASTRE_LOG, "[Viewport] plots bbox fetch", {
      zoom: z,
      bbox: {
        minLat: Number(bbox.minLat.toFixed(5)),
        minLng: Number(bbox.minLng.toFixed(5)),
        maxLat: Number(bbox.maxLat.toFixed(5)),
        maxLng: Number(bbox.maxLng.toFixed(5)),
      },
    });

    setLoadingPlots(true);

    habitatApi
      .getPlotsInBBox({
        minLat: bbox.minLat,
        minLng: bbox.minLng,
        maxLat: bbox.maxLat,
        maxLng: bbox.maxLng,
        zoom: z,
        planId: selectedPlanId ?? undefined,
      })
      .then(({ plots: list, truncated }) => {
        if (gen !== plotViewportGen.current) return;

        devLog(CADASTRE_LOG, "[Viewport] plots bbox response", {
          count: list.length,
          truncated,
        });

        lastPlotFetchRegion.current = debouncedRegion;
        lastPlotViewportHash.current = plotHash;
        setViewportPlots(list);
        setPlotsTruncated(!!truncated);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        console.warn(CADASTRE_LOG, "[Viewport] plots fetch FAILED", err);
        if (gen === plotViewportGen.current) {
          setViewportPlots([]);
        }
      })
      .finally(() => {
        if (gen === plotViewportGen.current) setLoadingPlots(false);
      });

    return () => {
      ac.abort();
    };
  }, [debouncedRegion, selectedPlanId, selectedSectorId]);

  /**
   * Pinned quartier — Layer 2: load the quartier's geometry ONCE into the
   * cache. Deliberately NOT keyed on the camera: the previous version
   * re-ran on every viewport change and flipped plotsGeometryReady(false)
   * whenever zoom dipped below MIN_SECTOR_VIEWPORT_ZOOM — each boundary
   * crossing unmounted all ~1,800 native polygons and remounted them on
   * the way back, and pinch-zooming across that line repeatedly was a
   * reliable native crash. Zoom LOD is handled downstream by prefix-sliced
   * tiers that never rebuild the descriptor set.
   */
  useEffect(() => {
    if (selectedSectorId == null || !sectorMetadataReady) return;
    if (isPlotRenderingHandledExternally()) return;
    if (sectorPlots.length === 0) return;
    if (sectorGeometryLoadedRef.current === selectedSectorId) return;
    sectorGeometryLoadedRef.current = selectedSectorId;

    const gen = ++sectorViewportGen.current;
    setLoadingViewportGeometry(true);

    devLog(CADASTRE_LOG, "[Sector geometry] one-shot quartier load", {
      sectorId: selectedSectorId,
      plots: sectorPlots.length,
    });

    void fetchSectorViewportGeometry({
      sectorId: selectedSectorId,
      planId: selectedPlanId,
      region: debouncedRegion,
      metadata: sectorPlots,
      maxPlots: MAX_NATIVE_MAP_CHILDREN_SECTOR,
    })
      .then((result) => {
        if (gen !== sectorViewportGen.current) return;
        setPlotGeometryRevision((n) => n + 1);
        setPlotsGeometryReady(true);

        devLog(CADASTRE_LOG, "[Sector geometry] ready", {
          batchPlots: result.batchPlots,
          drawable: result.drawableCount,
        });
      })
      .catch((err) => {
        if (gen !== sectorViewportGen.current) return;
        console.warn(CADASTRE_LOG, "[Sector geometry] fetch failed", err);
        setPlotsGeometryReady(true);
      })
      .finally(() => {
        if (gen === sectorViewportGen.current) {
          setLoadingViewportGeometry(false);
        }
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot per quartier; camera changes must not re-trigger it
  }, [selectedSectorId, selectedPlanId, sectorMetadataReady, sectorPlots]);

  const onRegionChange = useCallback(() => {
    /* Intentionally no setState — avoids re-rendering map layers every pan frame. */
  }, []);

  const onRegionChangeComplete = useCallback((r: Region) => {
    devLog(CADASTRE_LOG, "[Map] pan/zoom complete", {
      lat: Number(r.latitude.toFixed(5)),
      lng: Number(r.longitude.toFixed(5)),
      latDelta: Number(r.latitudeDelta.toFixed(5)),
      lngDelta: Number(r.longitudeDelta.toFixed(5)),
    });
    setRegion(r);
  }, []);

  const applyCadastreFilter = useCallback(
    async (
      planId: number,
      sectorId: number,
      mapRef: MapRef,
      districtFallback: DistrictFallback[] = [],
      opts?: { skipCameraFit?: boolean; sectorHint?: HabitatSector },
    ) => {
      const gen = ++applyGen.current;
      ++viewportGen.current;
      ++plotViewportGen.current;
      plotBboxAbort.current?.abort();
      plotBboxAbort.current = null;
      // Geometry cache intentionally NOT cleared on quartier switch — its
      // 25K-entry FIFO cap bounds memory to roughly the last 3–5 quartiers,
      // so revisiting a recent quartier redraws instantly with no geometry
      // refetch (see fetchSectorViewportGeometry, which skips cached ids).
      sectorGeometryLoadedRef.current = null;
      ++sectorViewportGen.current;
      lastSectorViewportHash.current = "";
      lastPlotFetchRegion.current = null;

      setSelectedPlanId(planId);
      setSelectedSectorId(sectorId);
      setSelectedSubSectorId(null);
      setPinnedSubSector(null);
      setSelectedPlot(null);
      setSectorPlots([]);
      setSectorMetadataReady(false);
      setRevealedPlotShapeCount(0);
      setLoadingPlots(true);
      setMapNavigating(true);
      setPlotsGeometryReady(false);

      void habitatApi.getSectorPlotCount(sectorId).then((count) => {
        if (gen === applyGen.current && count > 0) {
          setSectorPlotTotal(count);
        }
      });

      const planHint = plans.find((p) => p.id === planId);
      const sectorHint =
        opts?.sectorHint ??
        sectors.find((s) => s.id === sectorId) ??
        mapSectors.find((s) => s.id === sectorId) ??
        null;

      if (sectorHint) {
        setPinnedSector(sectorHint);
        // Warm the raster tile pyramid immediately — plots appear as fast
        // as the basemap and pinch-zoom never hits a cold tile.
        if (USE_HABITAT_RASTER_OVERLAY) {
          prefetchSectorRasterTiles(sectorHint);
        }
      }

      const skipCamera = opts?.skipCameraFit === true;

      // Slide to quartier center immediately (don't wait for plot fetch).
      if (sectorHint && !skipCamera) {
        const quickTarget = regionForHabitatSector(
          sectorHint,
          planHint,
          districtFallback,
        );
        setRegion(quickTarget);
        void animateHabitatMapToRegionWithRetry(
          mapRef,
          quickTarget,
          HABITAT_MAP_FLY_MS,
        );
      }

      devLog(CADASTRE_LOG, "loading all plots for quartier...", {
        zone: { id: planId, name: planHint?.name_ar || planHint?.name },
        quartier: {
          id: sectorId,
          name: sectorHint?.name_ar || sectorHint?.name,
        },
      });

      logCadastreQuartierFetchStart({
        planId,
        planName: planHint?.name_ar || planHint?.name,
        sectorId,
        sectorName: sectorHint?.name_ar || sectorHint?.name,
      });

      const quartierPerf = new CadastrePerfTrace("quartier_load", "plots_api");

      try {
        const resolved = await resolveSector(
          sectorId,
          planId,
          mapSectors,
          plans,
          queryClient,
        );

        if (!resolved || gen !== applyGen.current) {
          if (!resolved) {
            console.warn(CADASTRE_LOG, "quartier not found", { planId, sectorId });
          }
          return;
        }

        const { sector, planId: pid } = resolved;
        setPinnedSector(sector);
        // Re-run with the resolved sector's authoritative bounds (the hint
        // may have had none) — the previous sweep is aborted internally.
        if (USE_HABITAT_RASTER_OVERLAY && !sectorHint) {
          prefetchSectorRasterTiles(sector);
        }
        const plan = plans.find((p) => p.id === pid) ?? planHint;

        if (!sectorHint && !skipCamera) {
          const resolvedTarget = regionForHabitatSector(
            sector,
            plan,
            districtFallback,
          );
          setRegion(resolvedTarget);
          void animateHabitatMapToRegionWithRetry(
            mapRef,
            resolvedTarget,
            HABITAT_MAP_FLY_MS,
          );
        }

        // Unblock map — show quartier boundary immediately (like zone select).
        if (gen === applyGen.current) {
          setLoadingPlots(false);
          setMapNavigating(false);
        }

        // ── Mapbox GPU fast path ──────────────────────────────────────────
        // The GPU map renders plots from server vector tiles and fits the
        // camera from TileJSON bounds (done in MapboxCadastreMap) — neither
        // needs the per-plot metadata list. Fetching all plots here (e.g.
        // 7,798 rows across 16 requests + JSON decode ≈ 1.7s) blocked the
        // "getting your plan" window for data the map never uses. Defer it:
        // hydrate sectorPlots in the BACKGROUND for the only two remaining
        // consumers — sub-sector camera framing (3 quartiers, centroid
        // fallback) and plot-tap pre-fill (tap does its own detail fetch
        // regardless). The quartier now appears at pure tile speed.
        if (isCadastreGpuMapActive() && gen === applyGen.current) {
          setSectorMetadataReady(true);
          setPlotsGeometryReady(true);
          setPlotGeometryRevision((n) => n + 1);
          lastSectorViewportHash.current = "";
          lastPlotFetchRegion.current = null;
          quartierPerf.mark("camera");
          quartierPerf.finish({
            sector_id: sectorId,
            plots_loaded: 0,
            plots_drawn: 0,
            plots_with_geometry: 0,
            fetch_path: "vector_tiles (metadata deferred to background)",
            render_mode: "vector_tiles_gpu",
          });

          void fetchSectorPlotsCached(sectorId, queryClient)
            .then((res) => {
              if (gen !== applyGen.current) return;
              setSectorPlots(res.plots);
              if (res.total > 0) setSectorPlotTotal(res.total);
              setPlotsTruncated(res.truncated || res.plots.length < res.total);
            })
            .catch(() => {
              /* background hydration — tile rendering is unaffected */
            });
          return;
        }
        // ──────────────────────────────────────────────────────────────────

        const plotResult = await fetchSectorPlotsCached(sectorId, queryClient);
        if (gen !== applyGen.current) return;

        const { plots, total, truncated, fetchPath } = plotResult;
        quartierPerf.mark("decode");

        if (plots.length < total) {
          console.warn(CADASTRE_LOG, "quartier fetch incomplete", {
            sectorId,
            loaded: plots.length,
            total,
          });
        }

        await new Promise<void>((resolve) => {
          InteractionManager.runAfterInteractions(() => resolve());
        });
        if (gen !== applyGen.current) return;

        setSectorPlots(plots);
        setSectorPlotTotal(total);
        setPlotsTruncated(truncated || plots.length < total);

        const isActive = () => gen === applyGen.current;

        if (isPlotRenderingHandledExternally()) {
          setPlotsGeometryReady(true);
          setPlotGeometryRevision((n) => n + 1);
        }

        if (!skipCamera) {
          const cameraPlots = plots.length > 500 ? [] : plots;
          const target = await flyMapToQuartier(
            mapRef,
            sector,
            plan,
            cameraPlots,
            districtFallback,
            HABITAT_MAP_FLY_MS,
          );
          if (!isActive()) return;
          if (target) {
            setRegion(target);
            if (isPlotRenderingHandledExternally()) {
              void fitMapToHabitatPlots(
                resolveMapInstance(mapRef),
                plots,
                target,
                sector,
                HABITAT_MAP_ADJUST_MS,
              );
            }
          }
        }

        // Layer 2: viewport geometry fetch runs after camera + metadata are ready.
        lastSectorViewportHash.current = "";
        lastPlotFetchRegion.current = null;
        setSectorMetadataReady(true);
        quartierPerf.mark("camera");

        if (isPlotRenderingHandledExternally() && gen === applyGen.current) {
          const drawn = total;
          quartierPerf.mark("draw_prep");
          logCadastreQuartierPlotsLoaded({
            planId: pid,
            sectorId,
            sectorName: sector.name_ar || sector.name,
            plotsInDb: total,
            plotsLoaded: plots.length,
            plotsTruncated: truncated || plots.length < total,
            plotsWithGeometry: total,
            plotsDrawn: drawn,
            fetchPath,
          });
          logCadastreSelection({
            event: "quartier selected — GPU vector tiles",
            plan: plan ?? null,
            sector,
            sectorCountInPlan: sectors.filter((s) => s.plan_id === pid).length,
            plotsLoaded: plots.length,
            plotsTotalInDb: total,
            plotsTruncated: truncated || plots.length < total,
            plotsWithGeometry: total,
            viewportPlots: drawn,
          });
          logFilterCadastreApply(
            { id: pid, name: plan?.name_ar || plan?.name || String(pid) },
            { id: sectorId, name: sector.name_ar || sector.name },
            {
              foundInDb: total,
              loaded: plots.length,
              drawnOnMap: drawn,
              withGeometry: total,
            },
          );
          quartierPerf.finish({
            sector_id: sectorId,
            plots_loaded: plots.length,
            plots_drawn: drawn,
            plots_with_geometry: total,
            fetch_path: fetchPath,
            render_mode: "vector_tiles_gpu",
          });
        } else if (gen === applyGen.current) {
          logCadastreQuartierPlotsLoaded({
            planId: pid,
            sectorId,
            sectorName: sector.name_ar || sector.name,
            plotsInDb: total,
            plotsLoaded: plots.length,
            plotsTruncated: truncated || plots.length < total,
            plotsWithGeometry: 0,
            plotsDrawn: 0,
            fetchPath,
          });
          logCadastreSelection({
            event: "quartier selected — metadata only, viewport geometry next",
            plan: plan ?? null,
            sector,
            sectorCountInPlan: sectors.filter((s) => s.plan_id === pid).length,
            plotsLoaded: plots.length,
            plotsTotalInDb: total,
            plotsTruncated: truncated || plots.length < total,
            plotsWithGeometry: 0,
            viewportPlots: 0,
          });
          logFilterCadastreApply(
            { id: pid, name: plan?.name_ar || plan?.name || String(pid) },
            { id: sectorId, name: sector.name_ar || sector.name },
            {
              foundInDb: total,
              loaded: plots.length,
              drawnOnMap: 0,
              withGeometry: 0,
            },
          );
          devLog(
            `${CADASTRE_LOG} [Filter] >>> ${total} plots metadata loaded — viewport geometry on map idle`,
            { sectorId },
          );
          quartierPerf.finish({
            sector_id: sectorId,
            plots_loaded: plots.length,
            plots_drawn: 0,
            plots_with_geometry: 0,
            fetch_path: fetchPath,
            render_mode: "viewport_bbox_chunks",
          });
        }
      } catch (err) {
        console.error(CADASTRE_LOG, "failed to load quartier plots", {
          planId,
          sectorId,
          err,
        });
        if (gen === applyGen.current) {
          setSectorPlots([]);
          setSectorPlotTotal(0);
          setPlotsTruncated(false);
          setSectorMetadataReady(false);
          setPlotsGeometryReady(false);
          setRevealedPlotShapeCount(0);
        }
      } finally {
        if (gen === applyGen.current) {
          setLoadingPlots(false);
          setMapNavigating(false);
        }
      }
    },
    [plans, sectors, mapSectors, queryClient],
  );

  /** Zone only — zoom to plan, show quartier boundaries; user picks quartier next. */
  const applyZoneOnly = useCallback(
    async (
      planId: number,
      mapRef: MapRef,
      districtFallback: DistrictFallback[] = []
    ) => {
      const plan = plans.find((p) => p.id === planId);
      if (!plan) return;

      ++applyGen.current;
      ++viewportGen.current;
      ++plotViewportGen.current;
      sectorGeometryLoadedRef.current = null;
      setSelectedPlanId(planId);
      setSelectedSectorId(null);
      setSelectedSubSectorId(null);
      setPinnedSubSector(null);
      setSelectedPlot(null);
      setPinnedSector(null);
      setSectorPlots([]);
      setViewportPlots([]);
      setPlotsTruncated(false);
      setSectorPlotTotal(0);
      setPlotGeometryRevision(0);
      setSectorMetadataReady(false);
      setRevealedPlotShapeCount(0);
      setPlotsGeometryReady(false);
      lastSectorViewportHash.current = "";
      setMapNavigating(true);

      const target = regionForHabitatPlan(plan, districtFallback);
      setRegion(target);

      const sectorPromise =
        sectors.filter((s) => s.plan_id === planId).length > 0
          ? Promise.resolve(sectors.filter((s) => s.plan_id === planId))
          : queryClient
              .fetchQuery({
                queryKey: ["habitatSectors", planId],
                queryFn: () => habitatApi.getSectors(planId),
                staleTime: 30 * 60 * 1000,
              })
              .catch(() => [] as HabitatSector[]);

      const [, sectorList] = await Promise.all([
        mapRef.current
          ? animateHabitatMapToRegion(
              mapRef.current,
              target,
              HABITAT_MAP_ZONE_FLY_MS,
            )
          : Promise.resolve(),
        sectorPromise,
      ]);

      logCadastreZoneSelected({
        planId: plan.id,
        planName: plan.name_ar || plan.name,
        quartiersFound: sectorList.length,
        api: `GET /habitat/plans/${planId}/sectors`,
      });
      logCadastreSelection({
        event: "zone selected (awaiting quartier)",
        plan,
        sectorCountInPlan: sectorList.length,
        plotsLoaded: 0,
      });
      logFilterCadastreApply(
        { id: plan.id, name: plan.name_ar || plan.name },
        null,
      );
      setMapNavigating(false);
    },
    [plans, sectors, queryClient],
  );

  /** Legacy: zone + auto-first-quartier (showcase fallback only). */
  const applyPlanFilter = useCallback(
    async (
      planId: number,
      mapRef: MapRef,
      districtFallback: DistrictFallback[] = []
    ) => {
      const plan = plans.find((p) => p.id === planId);
      if (!plan || !mapRef.current) return;

      let sectorList = sectors.filter((s) => s.plan_id === planId);
      if (sectorList.length === 0) {
        try {
          sectorList = await habitatApi.getSectors(planId);
          queryClient.setQueryData(["habitatSectors", planId], sectorList);
        } catch {
          sectorList = [];
        }
      }

      if (sectorList.length > 0) {
        await applyCadastreFilter(
          planId,
          sectorList[0]!.id,
          mapRef,
          districtFallback
        );
        return;
      }

      await applyZoneOnly(planId, mapRef, districtFallback);
    },
    [plans, sectors, applyCadastreFilter, applyZoneOnly, queryClient]
  );

  const selectPlan = useCallback(
    (
      planId: number,
      mapRef: MapRef,
      districtFallback: DistrictFallback[] = []
    ) => applyZoneOnly(planId, mapRef, districtFallback),
    [applyZoneOnly]
  );

  const selectSector = useCallback(
    async (
      sectorId: number,
      mapRef: MapRef,
      districtFallback: DistrictFallback[] = []
    ) => {
      try {
        const pid =
          selectedPlanId ??
          sectors.find((s) => s.id === sectorId)?.plan_id ??
          mapSectors.find((s) => s.id === sectorId)?.plan_id;
        if (pid == null) {
          const resolved = await resolveSector(
            sectorId,
            null,
            mapSectors,
            plans,
            queryClient,
          );
          if (!resolved) return;
          await applyCadastreFilter(
            resolved.planId,
            sectorId,
            mapRef,
            districtFallback,
          );
          return;
        }
        await applyCadastreFilter(pid, sectorId, mapRef, districtFallback);
      } catch (err) {
        console.error(CADASTRE_LOG, "selectSector failed", { sectorId, err });
      }
    },
    [
      applyCadastreFilter,
      selectedPlanId,
      mapSectors,
      plans,
      sectors,
      queryClient,
    ],
  );

  /**
   * Sub-sector plots are a client-side filter of the already-fully-loaded
   * sectorPlots (Layer 1 metadata for the whole pinned quartier) — no extra
   * fetch needed. Sub-sectors have no polygon boundary of their own (only a
   * centroid), so selecting one only reframes the camera onto its plots;
   * the raster/GPU tile layer still draws the whole sector as before.
   */
  const selectSubSector = useCallback(
    (subSectorId: number, mapRef: MapRef) => {
      const subSector = subSectors.find((s) => s.id === subSectorId) ?? null;
      setSelectedSubSectorId(subSectorId);
      setPinnedSubSector(subSector);
      setSelectedPlot(null);

      const plotsInSubSector = sectorPlots.filter(
        (p) => p.sub_sector_id === subSectorId,
      );
      const fitTarget = regionForPlotCentroids(plotsInSubSector);
      const target =
        fitTarget ??
        (subSector?.centroid_lat != null && subSector?.centroid_lng != null
          ? {
              latitude: subSector.centroid_lat,
              longitude: subSector.centroid_lng,
              latitudeDelta: 0.01,
              longitudeDelta: 0.01,
            }
          : null);
      if (target) {
        setRegion(target);
        void animateHabitatMapToRegionWithRetry(
          mapRef,
          target,
          HABITAT_MAP_ADJUST_MS,
        );
      }
      devLog(CADASTRE_LOG, "sub-sector selected", {
        subSectorId,
        name: subSector?.name,
        plotsInSubSector: plotsInSubSector.length,
      });
    },
    [subSectors, sectorPlots],
  );

  const clearSubSectorSelection = useCallback(
    (mapRef?: MapRef) => {
      setSelectedSubSectorId(null);
      setPinnedSubSector(null);
      if (mapRef && pinnedSector) {
        const plan = plans.find((p) => p.id === pinnedSector.plan_id);
        const target = regionForHabitatSector(pinnedSector, plan, []);
        setRegion(target);
        void animateHabitatMapToRegionWithRetry(
          mapRef,
          target,
          HABITAT_MAP_ADJUST_MS,
        );
      }
    },
    [pinnedSector, plans],
  );

  const prefetchSectorPlots = useCallback(
    (sectorId: number) => {
      void queryClient.prefetchQuery({
        queryKey: ["habitatSectorPlots", sectorId],
        queryFn: () => habitatApi.getAllPlotsForSector(sectorId),
        staleTime: 0,
        gcTime: SECTOR_PLOTS_STALE_MS,
      });
    },
    [queryClient],
  );

  const clearCadastreFilter = useCallback((mapRef: MapRef) => {
    ++applyGen.current;
    ++viewportGen.current;
    ++plotViewportGen.current;
    ++sectorViewportGen.current;
    sectorGeometryLoadedRef.current = null;
    setSelectedPlanId(null);
    setSelectedSectorId(null);
    setSelectedSubSectorId(null);
    setPinnedSubSector(null);
    setSelectedPlot(null);
    setPinnedSector(null);
    setSectorPlots([]);
    setViewportPlots([]);
    setPlotsTruncated(false);
    setSectorPlotTotal(0);
    setPlotGeometryRevision(0);
    setSectorMetadataReady(false);
    setRevealedPlotShapeCount(0);
    setPlotsGeometryReady(false);
    lastSectorViewportHash.current = "";
    setLoadingPlots(false);
    setMapNavigating(true);
    void animateHabitatMapToRegion(
      mapRef.current,
      NOUAKCHOTT_REGION,
      HABITAT_MAP_ZONE_FLY_MS,
    ).finally(() => setMapNavigating(false));
    setRegion(NOUAKCHOTT_REGION);
    devLog(CADASTRE_LOG, "filter cleared");
  }, []);

  const runShowcaseCadastreOnMapOpen = useCallback(
    (mapRef: MapRef, districtFallback: DistrictFallback[] = []) =>
      showcaseCadastreOnMapOpen(
        {
          selectedPlanId,
          plans,
          sectors: mapSectors,
          applyPlanFilter,
          applyCadastreFilter
        },
        mapRef,
        districtFallback
      ),
    [selectedPlanId, plans, mapSectors, applyPlanFilter, applyCadastreFilter]
  );

  const selectPlot = useCallback(
    (plot: HabitatPlot, mapRef?: MapRef | null) => {
      const tapPerf = new CadastrePerfTrace("plot_tap");
      logPlotClickDetails("map data", plot);

      const plan =
        plot.plan ?? plans.find((p) => p.id === plot.plan_id) ?? undefined;
      const sector =
        plot.sector ??
        mapSectors.find((s) => s.id === plot.sector_id) ??
        sectors.find((s) => s.id === plot.sector_id) ??
        undefined;

      const fromSector =
        plot.id != null
          ? sectorPlots.find((p) => p.id === plot.id)
          : undefined;
      let merged = enrichPlotFromGeometryCache(
        fromSector ? { ...fromSector, ...plot } : plot,
      );
      merged = { ...merged, plan, sector };

      const map = mapRef?.current ?? null;
      const sectorId = plot.sector_id ?? sector?.id;
      const plotNumber = plot.plot_number?.trim();
      let detailPlotId = plot.id ?? null;

      setSelectedPlot(merged);
      tapPerf.mark("highlight");
      void focusMapOnSelectedPlot(map, merged, region).catch(() => undefined);

      void (async () => {
        // Plot numbers are NOT unique — the same number repeats across sectors
        // AND sub-sectors. If the tapped feature already carries its own unique
        // id, TRUST IT: a plot-number lookup would resolve by number and can
        // return a different same-numbered plot. Only look up by number when
        // the tapped feature has no id (a bare stub).
        const tappedId = plot.id != null && plot.id > 0 ? plot.id : null;
        if (tappedId) {
          tapPerf.mark("lookup");
        } else if (sectorId && plotNumber) {
          try {
            const { plot: authoritative } =
              await habitatApi.lookupPlotInSector(sectorId, plotNumber);
            tapPerf.mark("lookup");
            if (authoritative?.id) {
              detailPlotId = authoritative.id;
              merged = enrichPlotFromGeometryCache({
                ...merged,
                ...authoritative,
                plan: authoritative.plan ?? plan,
                sector: authoritative.sector ?? sector,
              });
            }
          } catch (err) {
            tapPerf.mark("lookup");
            console.warn(CADASTRE_LOG, "sector plot lookup failed", {
              sectorId,
              plotNumber,
              error: err,
            });
          }
        } else {
          tapPerf.mark("lookup");
        }

        tapPerf.mark("merge");

        if (detailPlotId) {
          try {
            const detail = await habitatApi.getPlot(detailPlotId);
            tapPerf.mark("metadata");
            if (detail) {
              merged = enrichPlotFromGeometryCache({
                ...merged,
                ...detail,
                plan: detail.plan ?? plan,
                sector: detail.sector ?? sector,
              });
              ingestPlotGeometryBatch([merged]);
              setPlotGeometryRevision((n) => n + 1);
              setSelectedPlot(merged);
              // Zoom IN to the plot now that geometry is available. On the
              // Mapbox tile path the tapped feature is a stub with no
              // geometry, so the initial focus (above) had nothing to fit —
              // this is the real zoom-to-plot once the detail resolves.
              void focusMapOnSelectedPlot(map, merged, region).catch(
                () => undefined,
              );
            }
          } catch (err) {
            tapPerf.mark("metadata");
            console.warn(CADASTRE_LOG, "plot detail fetch failed", {
              plotId: detailPlotId,
              error: err,
            });
          }
        } else {
          tapPerf.mark("metadata");
        }

        logPlotClickDetails("API detail", merged);
        tapPerf.mark("focus");

        InteractionManager.runAfterInteractions(() => {
          tapPerf.mark("popup");
          tapPerf.finish({
            plot_id: merged.id,
            plot_number: merged.plot_number,
            sector_id: merged.sector_id,
          });
        });
      })();
    },
    [plans, sectors, mapSectors, region, sectorPlots],
  );

  const searchAndSelectPlot = useCallback(
    async (
      query: string,
      mapRef: MapRef,
      districtFallback: DistrictFallback[] = []
    ): Promise<HabitatPlot | null> => {
      // Sanitize: trim + hard length cap so unbounded input never reaches the API.
      const q = query.trim().slice(0, 40);
      if (q.length < 2) return null;

      const gen = ++searchGen.current;
      const perf = new CadastrePerfTrace("plot_search");
      const norm = (s: string) => s.toLowerCase().replace(/\s+/g, "");
      const nq = norm(q);

      try {
        // Scope to the area the user is already browsing so a plot number
        // resolves within the pinned quartier, not a same-numbered plot
        // somewhere else in the city.
        const scope =
          selectedSectorId != null
            ? { sectorId: selectedSectorId, subSectorId: selectedSubSectorId }
            : undefined;
        const { plots: results } = await habitatApi.searchCadastre(q, scope);
        perf.mark("lookup");

        // A newer search superseded this one — drop the stale result so it
        // can't hijack the map/selection.
        if (gen !== searchGen.current) return null;

        // Deterministic choice. Critically, NEVER fall back to an arbitrary
        // results[0]: selecting a plot that doesn't match the query would send
        // the user to the wrong parcel. Only a real match is honoured.
        const exact = results.find((p) => norm(p.plot_number) === nq);
        const partial =
          exact ?? results.find((p) => norm(p.plot_number).includes(nq));
        const plot = exact ?? partial ?? null;
        const matchKind = exact ? "exact" : plot ? "partial" : "none";

        devLog(CADASTRE_LOG, "[Search] plot search", {
          query: q,
          scoped: scope != null,
          results: results.length,
          matchKind,
          chosen: plot?.plot_number ?? null,
        });

        if (!plot?.plan_id || !plot.sector_id) {
          perf.finish({
            query: q,
            match_kind: matchKind,
            results: results.length,
            selected: false,
          });
          return null;
        }

        await applyCadastreFilter(
          plot.plan_id,
          plot.sector_id,
          mapRef,
          districtFallback,
        );
        if (gen !== searchGen.current) return null;

        // Let the sector's cadastre (vector tiles + the fly-to-sector camera)
        // settle BEFORE zooming to the individual plot. Large sectors (e.g.
        // Ancient Airport, ~8K plots) stream their tiles in; selecting
        // immediately fired a second camera move before the cadastre had
        // rendered, leaving the map blank behind the plot card. One interaction
        // frame + a short beat guarantees the cadastre is on screen first.
        await new Promise<void>((resolve) => {
          InteractionManager.runAfterInteractions(() =>
            setTimeout(resolve, 400),
          );
        });
        if (gen !== searchGen.current) return null;
        selectPlot(plot, mapRef);

        perf.finish({
          query: q,
          match_kind: matchKind,
          results: results.length,
          selected: true,
          plot_id: plot.id,
          sector_id: plot.sector_id,
        });
        return plot;
      } catch (err) {
        if (gen === searchGen.current) {
          console.warn(CADASTRE_LOG, "[Search] plot search failed", {
            query: q,
            error: err,
          });
        }
        return null;
      }
    },
    [applyCadastreFilter, selectPlot, selectedSectorId, selectedSubSectorId]
  );

  const plotsSource = useMemo(() => {
    if (selectedSectorId != null) {
      const inSector = sectorPlots.filter(
        (p) => p.sector_id == null || p.sector_id === selectedSectorId,
      );
      if (selectedSubSectorId != null) {
        return inSector.filter((p) => p.sub_sector_id === selectedSubSectorId);
      }
      return inSector;
    }
    if (viewLevel === "plots" && viewportPlots.length > 0) {
      return viewportPlots;
    }
    return viewportPlots;
  }, [viewLevel, viewportPlots, selectedSectorId, selectedSubSectorId, sectorPlots]);

  const plotsToRender = useMemo(() => {
    // Pinned quartier: all data in sectorPlots; map draws via plotShapesToRender only.
    if (selectedSectorId != null) {
      return [];
    }

    const withGeom: HabitatPlot[] = [];

    if (selectedPlot && getPlotRings(selectedPlot).length > 0) {
      withGeom.push(selectedPlot);
    }

    for (const p of plotsSource) {
      if (selectedPlot && p.id === selectedPlot.id) {
        continue;
      }
      if (getPlotRings(p).length > 0) {
        withGeom.push(p);
        if (selectedSectorId == null && withGeom.length >= MAX_PLOTS_DRAWN) {
          break;
        }
      }
    }
    return withGeom;
  }, [plotsSource, selectedSectorId, selectedPlot]);

  /** All drawable plots of the pinned quartier — recomputes only when the dataset changes, never on pan/zoom. */
  const sectorDrawablePlots = useMemo(() => {
    if (isPlotRenderingHandledExternally() && selectedSectorId != null) return [];
    if (selectedSectorId == null) return [];
    if (!plotsGeometryReady || sectorPlots.length === 0) return [];

    let inSector = sectorPlots.filter(
      (p) => p.sector_id == null || p.sector_id === selectedSectorId,
    );
    if (selectedSubSectorId != null) {
      inSector = inSector.filter((p) => p.sub_sector_id === selectedSubSectorId);
    }
    return inSector.filter(
      (p) => hasStoredPlotGeometry(p) || getPlotRings(p).length > 0,
    );
  }, [
    selectedSectorId,
    selectedSubSectorId,
    sectorPlots,
    plotGeometryRevision,
    plotsGeometryReady,
  ]);

  /**
   * STATIC path — quartier fits the native budget (≤ MAX_NATIVE_MAP_CHILDREN_SECTOR,
   * e.g. all 1,800 plots): build the full shape set ONCE per quartier.
   * Deliberately independent of the camera region, so panning/zooming never
   * rebuilds, re-diffs, or churns the mounted polygons — the identity churn
   * of rebuilding ~1,800 shapes per camera move is what crashed the native
   * map, not the steady-state overlay count.
   */
  const sectorShapesStatic = useMemo(() => {
    if (sectorDrawablePlots.length === 0) return null;
    if (sectorDrawablePlots.length > MAX_NATIVE_MAP_CHILDREN_SECTOR) return null;
    return buildSectorPlotShapes(sectorDrawablePlots);
  }, [sectorDrawablePlots]);

  /** VIEWPORT path — oversized quartiers (4K–8K): spatial-index culling per camera move. */
  const plotShapesFull = useMemo(() => {
    if (sectorDrawablePlots.length === 0) return [];
    if (sectorShapesStatic != null) return sectorShapesStatic;

    let picked = selectPlotsToDraw(
      sectorDrawablePlots,
      debouncedRegion,
      MAX_NATIVE_MAP_CHILDREN_SECTOR,
    );
    if (selectedPlot) {
      picked = mergePlotIntoList(picked, selectedPlot);
    }
    return capPlotShapesForSector(buildSectorPlotShapes(picked));
  }, [sectorDrawablePlots, sectorShapesStatic, selectedPlot, debouncedRegion]);

  /**
   * Stable ordering with an evenly-strided spatial spread up front — during
   * the chunked reveal the quartier fills in uniformly across its whole
   * area instead of sweeping in database order. One array, never reordered
   * after build, so mounted polygon identity is permanent while pinned.
   */
  const orderedPlotShapes = useMemo(() => {
    const shapes = plotShapesFull;
    const SPREAD = 900;
    if (shapes.length <= SPREAD) return shapes;
    const stride = Math.ceil(shapes.length / SPREAD);
    const sampled: typeof shapes = [];
    const rest: typeof shapes = [];
    for (let i = 0; i < shapes.length; i++) {
      if (i % stride === 0 && sampled.length < SPREAD) {
        sampled.push(shapes[i]!);
      } else {
        rest.push(shapes[i]!);
      }
    }
    return sampled.concat(rest);
  }, [plotShapesFull]);

  /**
   * Binary LOD with hysteresis: every plot the server returned is mounted
   * whenever the camera is at plot-readable zoom — NO sampling, NO viewport
   * culling (product requirement: the full official cadastre, like the
   * paper sheet). Below plot zoom only the quartier boundary renders —
   * plots are sub-pixel there. Hysteresis (±0.4 zoom around the threshold)
   * means hovering or pinch-settling on the boundary can never flap the
   * whole set on and off repeatedly — the exact storm that crashed the map.
   */
  const plotsLodVisibleRef = useRef(false);
  const plotLodCount = useMemo(() => {
    const z = zoomFromRegion(debouncedRegion.longitudeDelta);
    const visible = plotsLodVisibleRef.current
      ? z >= MIN_ZOOM_SECTOR_PLOT_GEOM - 0.4
      : z >= MIN_ZOOM_SECTOR_PLOT_GEOM + 0.4;
    plotsLodVisibleRef.current = visible;
    return visible ? orderedPlotShapes.length : 0;
  }, [debouncedRegion.longitudeDelta, orderedPlotShapes]);

  useEffect(() => {
    if (
      selectedSectorId == null ||
      isPlotRenderingHandledExternally() ||
      !plotsGeometryReady
    ) {
      setRevealedPlotShapeCount(0);
      revealedSectorRef.current = null;
      revealedCountRef.current = 0;
      return;
    }

    // Single source of truth for the mounted count: small deltas apply in
    // one commit; large deltas — initial pin, LOD show/hide — stage in
    // chunks IN BOTH DIRECTIONS, so neither a mount storm nor a one-commit
    // mass removal ever hits the native map mid-gesture.
    const target = plotLodCount;
    const prev = revealedCountRef.current;
    if (Math.abs(target - prev) <= PLOT_SHAPE_CHUNK_SIZE * 2) {
      revealedCountRef.current = target;
      setRevealedPlotShapeCount(target);
      return;
    }
    return scheduleProgressiveReveal(
      target,
      (n) => {
        revealedCountRef.current = n;
        setRevealedPlotShapeCount(n);
      },
      undefined,
      undefined,
      prev,
    );
  }, [plotLodCount, plotsGeometryReady, selectedSectorId]);

  const plotShapesToRender = useMemo(() => {
    if (selectedSectorId == null) return undefined;
    if (isPlotRenderingHandledExternally()) return [];
    if (!plotsGeometryReady || orderedPlotShapes.length === 0) return [];
    // Sliced by the STAGED counter only — clamping by plotLodCount here
    // would unmount the whole set in one commit the instant LOD flips to 0,
    // bypassing the chunked removal the reveal effect schedules.
    return orderedPlotShapes.slice(0, revealedPlotShapeCount);
  }, [
    selectedSectorId,
    orderedPlotShapes,
    plotsGeometryReady,
    revealedPlotShapeCount,
  ]);

  const plotsRevealReady =
    selectedSectorId != null
      ? isPlotRenderingHandledExternally()
        ? !loadingPlots
        : plotsGeometryReady && !loadingPlots && !loadingViewportGeometry
      : (plotShapesToRender?.length ?? plotsToRender.length) > 0;

  const plotsDrawnCountResolved =
    isPlotRenderingHandledExternally() && selectedSectorId != null
      ? sectorPlotTotal || sectorPlots.length
      : plotShapesFull.length > 0
        ? Math.min(revealedPlotShapeCount, plotShapesFull.length)
        : plotShapesToRender?.length ?? plotsToRender.length;

  const plotsViewportCapped =
    selectedSectorId != null &&
    !isPlotRenderingHandledExternally() &&
    plotsGeometryReady &&
    sectorPlots.length > 0 &&
    plotsDrawnCountResolved < (sectorPlotTotal || sectorPlots.length);

  /**
   * While subSectorsQuery is still loading right after a sector is pinned,
   * tentatively assume it might have sub-sectors (avoids a "sub_sectors" ->
   * "plots" -> "sub_sectors" flicker for sectors that do have them) — it
   * settles to "plots" once the (fast, single-sector) query resolves empty.
   */
  const sectorMayHaveSubSectors =
    subSectors.length > 0 || (subSectorsLoading && selectedSectorId != null);

  const effectiveViewLevel: HabitatMapViewLevel =
    selectedSubSectorId != null
      ? "plots"
      : selectedSectorId != null
        ? sectorMayHaveSubSectors
          ? "sub_sectors"
          : "plots"
        : selectedPlanId != null
          ? "sectors"
          : viewLevel;

  return {
    initialRegion: NOUAKCHOTT_REGION,
    region,
    zoom,
    viewLevel: effectiveViewLevel,
    mapViewLevel: viewLevel,
    mapTier,
    mapNavigating,
    plans,
    sectors,
    mapSectors,
    plansLoading: plansQuery.isLoading,
    plansError: plansQuery.isError,
    sectorsLoading,
    pinnedSector,
    selectedPlanId,
    selectedSectorId,
    subSectors,
    subSectorsLoading,
    selectedSubSectorId,
    pinnedSubSector,
    selectSubSector,
    clearSubSectorSelection,
    selectedPlot,
    setSelectedPlot,
    plotsToRender,
    plotShapesToRender,
    plotsRevealReady,
    plotsTruncated,
    sectorPlotTotal,
    plotsDrawnCount: plotsDrawnCountResolved,
    plotsLoadedCount: plotsSource.length,
    plotsGeometryReady,
    plotsViewportCapped,
    loadingPlots: loadingPlots || loadingViewportGeometry,
    loadingViewport: loadingPlots || loadingViewportGeometry,
    prefetchSectorPlots,
    applyPlanFilter,
    applyZoneOnly,
    applyCadastreFilter,
    showcaseCadastreOnMapOpen: runShowcaseCadastreOnMapOpen,
    selectPlan,
    selectSector,
    clearCadastreFilter,
    selectPlot,
    searchAndSelectPlot,
    onRegionChange,
    onRegionChangeComplete,
  };
}
