/**
 * Real Mapbox (@rnmapbox/maps) map for the landmark guidance screen.
 *
 * Loaded ONLY via dynamic import (see LandmarkGuidanceScreen) after we confirm
 * the Mapbox engine is usable — importing @rnmapbox/maps in a runtime without
 * the native module (Expo Go) crashes at module evaluation, exactly like
 * MapboxCadastreMap.
 */
import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { StyleSheet, View, Text } from "react-native";
import Mapbox from "@rnmapbox/maps";
import {
  initMapboxEngine,
  MAPBOX_STYLE_SATELLITE,
  MAPBOX_STYLE_STREETS,
} from "../mapengine/MapEngine";

export type GLatLng = { latitude: number; longitude: number };
export type GMapRegion = {
  latitude: number;
  longitude: number;
  latitudeDelta: number;
  longitudeDelta: number;
};

export type MapboxGuidanceHandle = {
  fitAll: () => void;
  focusPlot: () => void;
  focusUser: () => void;
};

export type MapboxGuidanceMapProps = {
  initialRegion: GMapRegion;
  mapType: "satellite" | "standard";
  userLoc: GLatLng | null;
  polyCoords: GLatLng[];
  center: GLatLng;
  routeCoords: GLatLng[];
  roadEnd: GLatLng | null;
  sandEnd: GLatLng | null;
  fitCoords: GLatLng[];
  roadEndLabel?: string;
  onReady?: () => void;
};

const lngLat = (p: GLatLng): [number, number] => [p.longitude, p.latitude];

function boundsOf(pts: GLatLng[]) {
  let minLat = pts[0].latitude;
  let maxLat = pts[0].latitude;
  let minLng = pts[0].longitude;
  let maxLng = pts[0].longitude;
  for (const p of pts) {
    minLat = Math.min(minLat, p.latitude);
    maxLat = Math.max(maxLat, p.latitude);
    minLng = Math.min(minLng, p.longitude);
    maxLng = Math.max(maxLng, p.longitude);
  }
  return { minLat, maxLat, minLng, maxLng };
}

function lineFeature(coords: GLatLng[]) {
  return {
    type: "Feature" as const,
    geometry: {
      type: "LineString" as const,
      coordinates: coords.map(lngLat),
    },
    properties: {},
  };
}

function polygonFeature(ring: GLatLng[]) {
  const closed = [...ring.map(lngLat), lngLat(ring[0])];
  return {
    type: "Feature" as const,
    geometry: { type: "Polygon" as const, coordinates: [closed] },
    properties: {},
  };
}

export const MapboxGuidanceMap = forwardRef<
  MapboxGuidanceHandle,
  MapboxGuidanceMapProps
>(
  (
    {
      initialRegion,
      mapType,
      userLoc,
      polyCoords,
      center,
      routeCoords,
      roadEnd,
      sandEnd,
      fitCoords,
      roadEndLabel,
      onReady,
    },
    ref,
  ) => {
    const cameraRef = useRef<Mapbox.Camera>(null);
    const [ready, setReady] = useState(false);

    useEffect(() => {
      // Idempotent — sets the access token once for the whole app.
      initMapboxEngine(Mapbox);
    }, []);

    const styleURL =
      mapType === "standard" ? MAPBOX_STYLE_STREETS : MAPBOX_STYLE_SATELLITE;

    const fit = (pts: GLatLng[]) => {
      if (pts.length < 2) {
        if (pts.length === 1) {
          cameraRef.current?.setCamera({
            centerCoordinate: lngLat(pts[0]),
            zoomLevel: 16,
            animationDuration: 500,
          });
        }
        return;
      }
      const b = boundsOf(pts);
      cameraRef.current?.fitBounds(
        [b.maxLng, b.maxLat],
        [b.minLng, b.minLat],
        [90, 60, 120, 60],
        600,
      );
    };

    useImperativeHandle(ref, () => ({
      fitAll: () =>
        fit([...(userLoc ? [userLoc] : []), ...routeCoords, ...polyCoords]),
      focusPlot: () => fit(polyCoords.length ? polyCoords : [center]),
      focusUser: () => userLoc && fit([userLoc]),
    }));

    // Auto-fit once the map is ready and we have something to frame.
    useEffect(() => {
      if (!ready) return;
      const pts = [...fitCoords, ...polyCoords];
      if (pts.length >= 2) fit(pts);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, fitCoords, polyCoords]);

    const routeShape = useMemo(
      () => (routeCoords.length > 1 ? lineFeature(routeCoords) : null),
      [routeCoords],
    );
    const sandShape = useMemo(
      () => (roadEnd && sandEnd ? lineFeature([roadEnd, sandEnd]) : null),
      [roadEnd, sandEnd],
    );
    const plotShape = useMemo(
      () => (polyCoords.length >= 3 ? polygonFeature(polyCoords) : null),
      [polyCoords],
    );

    return (
      <Mapbox.MapView
        style={StyleSheet.absoluteFill}
        styleURL={styleURL}
        logoEnabled
        attributionEnabled
        attributionPosition={{ bottom: 8, left: 96 }}
        logoPosition={{ bottom: 8, left: 8 }}
        compassEnabled={false}
        scaleBarEnabled={false}
        rotateEnabled={false}
        pitchEnabled={false}
        onDidFinishLoadingMap={() => {
          setReady(true);
          onReady?.();
        }}
      >
        <Mapbox.Camera
          ref={cameraRef}
          defaultSettings={{
            centerCoordinate: [
              center.longitude || -15.9785,
              center.latitude || 18.0858,
            ],
            zoomLevel: 14,
          }}
          maxZoomLevel={20}
          minZoomLevel={3}
        />

        {/* Plot polygon */}
        {plotShape ? (
          <Mapbox.ShapeSource id="guidance-plot" shape={plotShape as any}>
            <Mapbox.FillLayer
              id="guidance-plot-fill"
              style={{ fillColor: "#00A699", fillOpacity: 0.28 }}
            />
            <Mapbox.LineLayer
              id="guidance-plot-line"
              style={{ lineColor: "#00A699", lineWidth: 3 }}
            />
          </Mapbox.ShapeSource>
        ) : null}

        {/* Shortest road */}
        {routeShape ? (
          <Mapbox.ShapeSource id="guidance-route" shape={routeShape as any}>
            <Mapbox.LineLayer
              id="guidance-route-line"
              style={{
                lineColor: "#0A66FF",
                lineWidth: 5,
                lineCap: "round",
                lineJoin: "round",
              }}
            />
          </Mapbox.ShapeSource>
        ) : null}

        {/* Off-road (sand) stretch — dashed */}
        {sandShape ? (
          <Mapbox.ShapeSource id="guidance-sand" shape={sandShape as any}>
            <Mapbox.LineLayer
              id="guidance-sand-line"
              style={{
                lineColor: "#FF8C00",
                lineWidth: 4,
                lineDasharray: [2, 2],
                lineCap: "round",
              }}
            />
          </Mapbox.ShapeSource>
        ) : null}

        {/* Plot centroid pin */}
        {polyCoords.length >= 3 ? (
          <Mapbox.MarkerView coordinate={lngLat(center)} anchor={{ x: 0.5, y: 1 }}>
            <View style={styles.plotPin}>
              <View style={styles.plotPinDot} />
            </View>
          </Mapbox.MarkerView>
        ) : null}

        {/* Where the road ends */}
        {roadEnd ? (
          <Mapbox.MarkerView coordinate={lngLat(roadEnd)} anchor={{ x: 0.5, y: 0.5 }}>
            <View style={styles.roadEndWrap}>
              <View style={styles.roadEndDot} />
              {roadEndLabel ? (
                <Text style={styles.roadEndLabel}>{roadEndLabel}</Text>
              ) : null}
            </View>
          </Mapbox.MarkerView>
        ) : null}

        {/* User */}
        {userLoc ? (
          <Mapbox.MarkerView coordinate={lngLat(userLoc)} anchor={{ x: 0.5, y: 0.5 }}>
            <View style={styles.userDot} />
          </Mapbox.MarkerView>
        ) : null}
      </Mapbox.MapView>
    );
  },
);
MapboxGuidanceMap.displayName = "MapboxGuidanceMap";

const styles = StyleSheet.create({
  userDot: {
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: "#2DD4BF",
    borderWidth: 3,
    borderColor: "#FFFFFF",
  },
  plotPin: {
    width: 22,
    height: 30,
    alignItems: "center",
    justifyContent: "flex-start",
  },
  plotPinDot: {
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: "#00A699",
    borderWidth: 2.5,
    borderColor: "#FFFFFF",
  },
  roadEndWrap: { flexDirection: "row", alignItems: "center", gap: 6 },
  roadEndDot: {
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: "#FF8C00",
    borderWidth: 2,
    borderColor: "#FFFFFF",
  },
  roadEndLabel: {
    fontSize: 11,
    fontWeight: "700",
    color: "#7C2D12",
    backgroundColor: "rgba(255,255,255,0.9)",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    overflow: "hidden",
  },
});

export default MapboxGuidanceMap;
