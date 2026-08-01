import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Platform,
} from "react-native";
import MapView, { Marker, Polyline, Polygon, UrlTile } from "react-native-maps";
import Constants from "expo-constants";
import { getMapProvider } from "../utils/mapProvider";
import { resolveLandmarkMapGeometry } from "../utils/landmarkMapGeometry";
import { canAttemptMapboxLoad } from "../mapengine/MapEngine";
import type {
  MapboxGuidanceHandle,
  MapboxGuidanceMapProps,
} from "../components/MapboxGuidanceMap";
import * as Location from "expo-location";
import { MaterialIcons } from "@expo/vector-icons";
import { useTranslation } from "react-i18next";

type LatLng = { latitude: number; longitude: number };
type MapRegion = {
  latitude: number;
  longitude: number;
  latitudeDelta: number;
  longitudeDelta: number;
};
type LandmarkGuidanceParams = {
  landmark: any;
  polygonRings?: LatLng[][];
  mapCenter?: LatLng | null;
  mapRegion?: MapRegion | null;
};

// Prefer the EAS-injected public env var, fall back to app.json extra.
const MAPBOX_TOKEN =
  (process.env.EXPO_PUBLIC_MAPBOX_TOKEN as string | undefined) ||
  ((Constants.expoConfig?.extra as any)?.mapboxToken as string | undefined);

/** Real Mapbox raster tiles (satellite-streets / streets) rendered inside the map. */
function mapboxTileUrl(kind: "satellite" | "standard"): string {
  const style = kind === "satellite" ? "satellite-streets-v12" : "streets-v12";
  return `https://api.mapbox.com/styles/v1/mapbox/${style}/tiles/512/{z}/{x}/{y}@2x?access_token=${MAPBOX_TOKEN}`;
}

// Anything shorter than this is treated as "the road reaches the plot" — no
// off-road stretch is drawn (avoids a meaningless 3 m dashed line).
const SAND_THRESHOLD_M = 20;

// ── Pure geometry helpers (production-safe, no external deps) ────────────────
const EARTH_R = 6371000;
function haversine(a: LatLng, b: LatLng): number {
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.sin(dLon / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return EARTH_R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s));
}

function toLatLng(pair: number[]): LatLng {
  return { latitude: pair[1], longitude: pair[0] };
}

/** Average of the plot vertices — the centroid we route toward. */
function centroidOf(coords: LatLng[]): LatLng {
  const n = coords.length || 1;
  let la = 0;
  let lo = 0;
  coords.forEach((c) => {
    la += c.latitude;
    lo += c.longitude;
  });
  return { latitude: la / n, longitude: lo / n };
}

/** Closest point on segment a→b to p (equirectangular projection at p's lat). */
function nearestOnSegment(p: LatLng, a: LatLng, b: LatLng): LatLng {
  const k = Math.cos((p.latitude * Math.PI) / 180) || 1;
  const ax = a.longitude * k;
  const ay = a.latitude;
  const bx = b.longitude * k;
  const by = b.latitude;
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t =
    len2 > 0
      ? ((p.longitude * k - ax) * dx + (p.latitude - ay) * dy) / len2
      : 0;
  t = Math.max(0, Math.min(1, t));
  return { latitude: ay + t * dy, longitude: (ax + t * dx) / k };
}

/** Closest point on the plot boundary (all edges) to p. */
function nearestOnPolygon(p: LatLng, coords: LatLng[]): LatLng {
  let best = coords[0];
  let bestD = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const q = nearestOnSegment(p, coords[i], coords[(i + 1) % coords.length]);
    const d = haversine(p, q);
    if (d < bestD) {
      bestD = d;
      best = q;
    }
  }
  return best;
}

function formatDist(m: number | null | undefined): string {
  if (m == null || !Number.isFinite(m)) return "—";
  if (m >= 1000) return `${(m / 1000).toFixed(1)} km`;
  return `${Math.round(m)} m`;
}

export const LandmarkGuidanceScreen = ({
  route,
  navigation,
}: {
  route: { params: LandmarkGuidanceParams };
  navigation: any;
}) => {
  const { landmark } = route.params;
  const { t } = useTranslation();

  const mapRef = useRef<MapView | null>(null);
  const watchRef = useRef<Location.LocationSubscription | null>(null);

  const [followingUser, setFollowingUser] = useState(false);
  const [userLoc, setUserLoc] = useState<LatLng | null>(null);
  const [routeCoords, setRouteCoords] = useState<LatLng[]>([]);
  const [roadEnd, setRoadEnd] = useState<LatLng | null>(null);
  const [sandEnd, setSandEnd] = useState<LatLng | null>(null);
  const [roadMeters, setRoadMeters] = useState<number | null>(null);
  const [sandMeters, setSandMeters] = useState<number>(0);
  const [durationS, setDurationS] = useState<number | null>(null);
  const [noRoadRoute, setNoRoadRoute] = useState(false);
  const [loading, setLoading] = useState(true);
  const [mapType, setMapType] = useState<"satellite" | "standard">("satellite");
  const [mapReady, setMapReady] = useState(false);
  const [fitCoords, setFitCoords] = useState<LatLng[]>([]);

  // Real Mapbox map (@rnmapbox) — dynamically imported so a runtime without the
  // native module (Expo Go) never crashes. Falls back to react-native-maps.
  const mbxRef = useRef<MapboxGuidanceHandle>(null);
  const [MbxMap, setMbxMap] = useState<React.ComponentType<
    MapboxGuidanceMapProps & { ref?: React.Ref<MapboxGuidanceHandle> }
  > | null>(null);
  useEffect(() => {
    if (!canAttemptMapboxLoad()) return;
    let cancelled = false;
    void import("../components/MapboxGuidanceMap")
      .then((mod) => {
        if (!cancelled) setMbxMap(() => mod.MapboxGuidanceMap as any);
      })
      .catch(() => {
        /* stay on the react-native-maps fallback */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Plot geometry: use the SAME resolver the details map uses (habitat plot /
  // corner points / sides), passed through by LandmarkDetails. Fall back to
  // resolving locally so the screen still works if opened without params.
  const { polyCoords, center } = useMemo(() => {
    let rings = route.params.polygonRings;
    let c = route.params.mapCenter ?? null;
    if (!rings || !rings.length) {
      const resolved = resolveLandmarkMapGeometry(landmark);
      rings = resolved.polygonRings;
      c = c ?? resolved.mapCenter;
    }
    const ring = (rings && rings[0]) || [];
    const coords = ring.filter(
      (p) => Number.isFinite(p.latitude) && Number.isFinite(p.longitude),
    );
    return { polyCoords: coords, center: c ?? centroidOf(coords) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [landmark]);

  const hasPlot = polyCoords.length >= 3 && Number.isFinite(center.latitude);

  const initialRegion = useMemo<MapRegion>(() => {
    const base = route.params.mapRegion;
    if (base) {
      // Zoom out from the tight detail crop so there's room for the route.
      return {
        latitude: base.latitude,
        longitude: base.longitude,
        latitudeDelta: Math.max(base.latitudeDelta * 3, 0.004),
        longitudeDelta: Math.max(base.longitudeDelta * 3, 0.004),
      };
    }
    return {
      latitude: center.latitude || 18.0858,
      longitude: center.longitude || -15.9785,
      latitudeDelta: 0.02,
      longitudeDelta: 0.02,
    };
  }, [center, route.params.mapRegion]);

  // Reliable fit: only runs once the map is ready AND we have coords to fit.
  useEffect(() => {
    if (!mapReady || fitCoords.length < 2) return;
    const all = [...fitCoords, ...polyCoords];
    mapRef.current?.fitToCoordinates(all, {
      edgePadding: { top: 90, right: 60, bottom: 90, left: 60 },
      animated: true,
    });
  }, [mapReady, fitCoords, polyCoords]);

  /**
   * ONE Mapbox Directions call. We ask for alternatives and keep the SHORTEST
   * road by distance. The route's last coordinate is where the drivable road
   * gets closest to the plot — "where the road ends". From there we draw the
   * off-road ("sand") stretch to the nearest point on the plot boundary.
   */
  const fetchRoute = useCallback(
    async (start: LatLng) => {
      setLoading(true);
      try {
        if (!MAPBOX_TOKEN) throw new Error("missing_token");

        // Single fastest route (no alternatives) + simplified geometry = a much
        // smaller, faster response. 8s hard cap so it never hangs.
        const url =
          `https://api.mapbox.com/directions/v5/mapbox/driving/` +
          `${start.longitude},${start.latitude};${center.longitude},${center.latitude}` +
          `?geometries=geojson&overview=simplified&alternatives=false&access_token=${MAPBOX_TOKEN}`;

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timeoutId);

        const body = await res.json();
        const routes: any[] = Array.isArray(body?.routes) ? body.routes : [];
        if (!routes.length) throw new Error("no_route");

        const best = routes[0];
        const coords: LatLng[] = (best.geometry?.coordinates || []).map(
          toLatLng,
        );
        if (coords.length < 2) throw new Error("empty_geometry");

        const end = coords[coords.length - 1];
        const plotPt = nearestOnPolygon(end, polyCoords);
        const sand = haversine(end, plotPt);
        const hasSand = sand > SAND_THRESHOLD_M;

        setRouteCoords(coords);
        setRoadMeters(typeof best.distance === "number" ? best.distance : null);
        setDurationS(typeof best.duration === "number" ? best.duration : null);
        setRoadEnd(hasSand ? end : null);
        setSandEnd(hasSand ? plotPt : null);
        setSandMeters(hasSand ? sand : 0);
        setNoRoadRoute(false);
        setFitCoords([start, ...coords]);
      } catch (e) {
        // Honest fallback: no road route. Show a straight line to the plot edge
        // and label it clearly — never fabricate a fake winding road.
        const plotPt = nearestOnPolygon(start, polyCoords);
        setRouteCoords([]);
        setRoadMeters(null);
        setDurationS(null);
        setRoadEnd(start);
        setSandEnd(plotPt);
        setSandMeters(haversine(start, plotPt));
        setNoRoadRoute(true);
        setFitCoords([start, center]);
        if ((e as Error)?.message === "missing_token") {
          Alert.alert(
            t("guidance.routeError", "Route Error"),
            t("guidance.apiErrorFallback", "Navigation service unavailable."),
          );
        }
      } finally {
        setLoading(false);
      }
    },
    [center, polyCoords, t],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!hasPlot) {
        setLoading(false);
        return;
      }
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== "granted") {
        Alert.alert(t("common.error"), t("search.networkError"));
        setLoading(false);
        return;
      }

      // INSTANT: route from the last-known fix immediately (no cold-GPS wait,
      // which was taking ~30s), then silently refine with a fresh fix.
      let routed = false;
      try {
        const last = await Location.getLastKnownPositionAsync();
        if (last && !cancelled) {
          const start = {
            latitude: last.coords.latitude,
            longitude: last.coords.longitude,
          };
          setUserLoc(start);
          fetchRoute(start);
          routed = true;
        }
      } catch {
        /* fall through to a fresh fix */
      }

      let current;
      try {
        current = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
      } catch {
        if (!routed) setLoading(false);
        return;
      }
      if (cancelled) return;
      const start = {
        latitude: current.coords.latitude,
        longitude: current.coords.longitude,
      };
      setUserLoc(start);
      // Only recompute if we didn't already route, or the fresh fix moved a lot.
      if (!routed) fetchRoute(start);

      watchRef.current = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.Balanced,
          distanceInterval: 5,
          timeInterval: 2000,
        },
        (pos) => {
          const p = {
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
          };
          setUserLoc(p);
          if (followingUser && mapRef.current) {
            mapRef.current.animateCamera(
              { center: p, zoom: 16 },
              { duration: 500 },
            );
          }
        },
      );
    })();
    return () => {
      cancelled = true;
      watchRef.current?.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const totalMeters = (roadMeters || 0) + (sandMeters || 0);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          style={styles.iconBtn}
        >
          <MaterialIcons name="arrow-back" size={20} color="#111827" />
        </TouchableOpacity>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {t("guidance.title", "Guidance")}
        </Text>
        <View style={styles.iconBtn} />
      </View>

      <View style={styles.mapWrap}>
        {MbxMap ? (
          <MbxMap
            ref={mbxRef}
            initialRegion={initialRegion}
            mapType={mapType}
            userLoc={userLoc}
            polyCoords={polyCoords}
            center={center}
            routeCoords={routeCoords}
            roadEnd={roadEnd}
            sandEnd={sandEnd}
            fitCoords={fitCoords}
            roadEndLabel={
              sandMeters > 0
                ? `${t("guidance.roadEnds", "Road ends here")} · ${formatDist(sandMeters)}`
                : undefined
            }
            onReady={() => setMapReady(true)}
          />
        ) : (
          <MapView
            ref={mapRef}
            provider={getMapProvider()}
            style={{ flex: 1 }}
          // Android: hide the base so only Mapbox raster tiles show. iOS: use a
          // SATELLITE base so even if a Mapbox tile is slow/missing it's still
          // imagery (never the Apple standard map) — Mapbox tiles draw on top.
          mapType={
            Platform.OS === "android"
              ? "none"
              : mapType === "satellite"
                ? "satellite"
                : "standard"
          }
          initialRegion={initialRegion}
          onMapReady={() => setMapReady(true)}
          scrollEnabled
          zoomEnabled
          rotateEnabled={false}
          pitchEnabled={false}
          showsPointsOfInterest={false}
          showsBuildings={false}
          showsTraffic={false}
          showsIndoors={false}
          showsCompass={false}
          showsScale={false}
          toolbarEnabled={false}
          cacheEnabled
          loadingEnabled
          loadingIndicatorColor="#00A699"
          loadingBackgroundColor="#FFF"
          maxZoomLevel={20}
          minZoomLevel={3}
        >
          {/* Real Mapbox map tiles */}
          <UrlTile
            urlTemplate={mapboxTileUrl(mapType)}
            tileSize={512}
            maximumZ={20}
            zIndex={-1}
          />

          {/* Plot highlight */}
          {polyCoords.length >= 3 && (
            <Polygon
              coordinates={polyCoords}
              fillColor="rgba(0, 166, 153, 0.28)"
              strokeColor="#00A699"
              strokeWidth={3}
            />
          )}

          {/* Shortest road (solid blue) */}
          {routeCoords.length > 1 && (
            <Polyline
              coordinates={routeCoords}
              strokeColor="#0A66FF"
              strokeWidth={5}
            />
          )}

          {/* Off-road "sand" stretch (dashed orange) */}
          {roadEnd && sandEnd && (
            <Polyline
              coordinates={[roadEnd, sandEnd]}
              strokeColor="#FF8C00"
              strokeWidth={4}
              lineDashPattern={[10, 8]}
            />
          )}

          {/* Plot centroid */}
          {polyCoords.length >= 3 && (
            <Marker
              coordinate={center}
              anchor={{ x: 0.5, y: 0.5 }}
              tracksViewChanges={false}
            >
              <View style={styles.plotDot}>
                <MaterialIcons name="place" size={14} color="#FFFFFF" />
              </View>
            </Marker>
          )}

          {/* Where the road ends */}
          {roadEnd && sandMeters > 0 && (
            <Marker
              coordinate={roadEnd}
              anchor={{ x: 0.5, y: 0.5 }}
              title={t("guidance.roadEnds", "Road ends here")}
              description={`${t("guidance.sand", "Off-road")}: ${formatDist(sandMeters)}`}
              tracksViewChanges={false}
            >
              <View style={styles.roadEndDot}>
                <MaterialIcons name="do-not-step" size={13} color="#FFFFFF" />
              </View>
            </Marker>
          )}

          {/* User */}
          {userLoc && (
            <Marker
              coordinate={userLoc}
              anchor={{ x: 0.5, y: 0.5 }}
              tracksViewChanges={false}
            >
              <View style={styles.userDot} />
            </Marker>
          )}
          </MapView>
        )}
        {loading && (
          <View style={styles.loadingOverlay}>
            <ActivityIndicator color="#FFFFFF" />
          </View>
        )}
      </View>

      <View style={styles.infoPanel}>
        <View style={styles.infoRow}>
          <Text style={styles.infoPrimary}>
            {loading && !routeCoords.length && !noRoadRoute
              ? t("guidance.calculating", "Calculating...")
              : formatDist(totalMeters)}
          </Text>
          {durationS !== null && (
            <Text style={styles.infoSecondary}>
              {Math.max(1, Math.round(durationS / 60))}{" "}
              {t("guidance.min", "min")}
            </Text>
          )}
        </View>

        {/* Breakdown chips: on-road vs off-road */}
        {(routeCoords.length > 0 || noRoadRoute) && (
          <View style={styles.chipsRow}>
            {!noRoadRoute && (
              <View style={styles.chip}>
                <View
                  style={[styles.chipDot, { backgroundColor: "#0A66FF" }]}
                />
                <Text style={styles.chipText}>
                  {t("guidance.onRoad", "On road")} · {formatDist(roadMeters)}
                </Text>
              </View>
            )}
            {sandMeters > 0 && (
              <View style={styles.chip}>
                <View
                  style={[styles.chipDot, { backgroundColor: "#FF8C00" }]}
                />
                <Text style={styles.chipText}>
                  {t("guidance.sand", "Off-road")} · {formatDist(sandMeters)}
                </Text>
              </View>
            )}
          </View>
        )}

        {/* Clear engineering statement of the off-road situation */}
        {noRoadRoute ? (
          <View style={styles.notice}>
            <MaterialIcons name="warning" size={16} color="#FF8C00" />
            <Text style={styles.noticeText}>
              {t(
                "guidance.noRoadRouteHint",
                "No road reaches this plot. Straight-line distance shown.",
              )}
            </Text>
          </View>
        ) : sandMeters > 0 ? (
          <View style={styles.notice}>
            <MaterialIcons name="terrain" size={16} color="#FF8C00" />
            <Text style={styles.noticeText}>
              {t("guidance.roadEndsHint", {
                m: formatDist(sandMeters),
                defaultValue:
                  "The road ends {{m}} before the plot — cross the off-road stretch on foot.",
              })}
            </Text>
          </View>
        ) : routeCoords.length > 0 ? (
          <View style={styles.notice}>
            <MaterialIcons name="check-circle" size={16} color="#00A699" />
            <Text style={styles.noticeText}>
              {t("guidance.reachesPlot", "The road reaches the plot.")}
            </Text>
          </View>
        ) : null}

        <View style={styles.actionsRow}>
          <TouchableOpacity
            style={styles.controlBtn}
            onPress={() =>
              setMapType(mapType === "satellite" ? "standard" : "satellite")
            }
          >
            <MaterialIcons
              name={mapType === "satellite" ? "map" : "satellite"}
              size={18}
              color="#111827"
            />
            <Text style={styles.controlText}>
              {mapType === "satellite"
                ? t("guidance.standard", "Standard")
                : t("guidance.satellite", "Satellite")}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.controlBtn}
            onPress={() => userLoc && fetchRoute(userLoc)}
          >
            <MaterialIcons name="refresh" size={18} color="#111827" />
            <Text style={styles.controlText}>
              {t("guidance.recalculate", "Recalculate")}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.controlBtn}
            onPress={() => {
              if (mbxRef.current) {
                mbxRef.current.fitAll();
                return;
              }
              const all = [
                ...(userLoc ? [userLoc] : []),
                ...(routeCoords.length ? routeCoords : [center]),
                ...polyCoords,
              ];
              if (all.length >= 2) {
                mapRef.current?.fitToCoordinates(all, {
                  edgePadding: { top: 90, right: 60, bottom: 90, left: 60 },
                  animated: true,
                });
              }
            }}
          >
            <MaterialIcons name="fit-screen" size={18} color="#111827" />
            <Text style={styles.controlText}>
              {t("guidance.overview", "Overview")}
            </Text>
          </TouchableOpacity>
        </View>

        <View style={styles.actionsRow}>
          <TouchableOpacity
            style={styles.controlBtn}
            onPress={() => {
              if (mbxRef.current) {
                mbxRef.current.focusPlot();
                return;
              }
              mapRef.current?.animateToRegion(initialRegion, 400);
            }}
          >
            <MaterialIcons name="flag" size={18} color="#111827" />
            <Text style={styles.controlText}>{t("guidance.plot", "Plot")}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.controlBtn}
            onPress={() => setFollowingUser((v) => !v)}
          >
            <MaterialIcons
              name={followingUser ? "gps-fixed" : "gps-not-fixed"}
              size={18}
              color="#111827"
            />
            <Text style={styles.controlText}>
              {followingUser
                ? t("guidance.following", "Following")
                : t("guidance.follow", "Follow")}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.controlBtn}
            onPress={() => {
              if (mbxRef.current) {
                mbxRef.current.focusUser();
                return;
              }
              if (userLoc)
                mapRef.current?.animateCamera(
                  { center: userLoc, zoom: 16 },
                  { duration: 400 },
                );
            }}
          >
            <MaterialIcons name="my-location" size={18} color="#111827" />
            <Text style={styles.controlText}>
              {t("guidance.myLocation", "My Location")}
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#FFFFFF" },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: "#F0F0F0",
    marginTop: "15%",
  },
  headerTitle: { fontSize: 16, fontWeight: "800", color: "#111827" },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#E5E7EB",
  },
  mapWrap: { height: "58%", backgroundColor: "#000" },
  loadingOverlay: {
    position: "absolute",
    top: 8,
    right: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    backgroundColor: "rgba(0,0,0,0.4)",
    borderRadius: 8,
  },
  userDot: {
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: "#2DD4BF",
    borderWidth: 3,
    borderColor: "#FFFFFF",
  },
  plotDot: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: "#00A699",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: "#FFFFFF",
  },
  roadEndDot: {
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: "#FF8C00",
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    borderColor: "#FFFFFF",
  },
  infoPanel: { flex: 1, paddingHorizontal: 16, paddingTop: 10 },
  infoRow: { flexDirection: "row", alignItems: "baseline", gap: 10 },
  infoPrimary: { fontSize: 22, fontWeight: "800", color: "#111827" },
  infoSecondary: { fontSize: 14, fontWeight: "700", color: "#6B7280" },
  chipsRow: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 20,
    backgroundColor: "#F3F4F6",
  },
  chipDot: { width: 8, height: 8, borderRadius: 4 },
  chipText: { fontSize: 12.5, fontWeight: "700", color: "#374151" },
  notice: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: "#FFF7ED",
    borderRadius: 10,
    borderLeftWidth: 3,
    borderLeftColor: "#FF8C00",
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginTop: 10,
  },
  noticeText: {
    flex: 1,
    fontSize: 12.5,
    color: "#7C2D12",
    fontWeight: "600",
    lineHeight: 18,
  },
  actionsRow: { flexDirection: "row", gap: 10, marginTop: 10 },
  controlBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: "#E5E7EB",
    borderRadius: 10,
    backgroundColor: "#FAFAFA",
  },
  controlText: { color: "#111827", fontWeight: "700", fontSize: 12.5 },
});

export default LandmarkGuidanceScreen;
