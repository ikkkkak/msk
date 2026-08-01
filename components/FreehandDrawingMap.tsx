/**
 * Freehand Drawing Map Component
 * Airbnb-style paint/drawing mechanism for area selection
 * Features:
 * - Freehand drawing (drag to draw)
 * - Small top controls
 * - Clean, professional UI
 */

import React, { useState, useRef, useCallback, useMemo } from 'react';
import {
  View,
  StyleSheet,
  Platform,
  PanResponder,
  TouchableOpacity,
  Text,
} from 'react-native';
import MapView, { Region, Polygon, Polyline } from 'react-native-maps';
import { MaterialIcons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { useTranslation } from 'react-i18next';
import { theme } from '../theme';
import {
  simplifyPath,
  validatePolygon,
  polygonAreaM2,
  type LatLng,
} from '../utils/geoPolygon';

/** Human-readable area: "820 m²" or "1.4 ha". */
function formatArea(m2: number): string {
  if (m2 >= 10000) return `${(m2 / 10000).toFixed(2)} ha`;
  return `${Math.round(m2)} m²`;
}


interface FreehandDrawingMapProps {
  mapRef: React.MutableRefObject<MapView | null>;
  initialRegion?: Region;
  isDrawing: boolean;
  onDrawingChange: (isDrawing: boolean) => void;
  onApplyPolygon: (
    polygon: LatLng[],
    meta?: { areaM2: number; centroid: LatLng },
  ) => void;
  mapType?: 'standard' | 'satellite';
  onMapTypeChange?: (type: 'standard' | 'satellite') => void;
}

export const FreehandDrawingMap: React.FC<FreehandDrawingMapProps> = ({
  mapRef,
  initialRegion,
  isDrawing,
  onDrawingChange,
  onApplyPolygon,
  mapType = 'standard',
  onMapTypeChange,
}) => {
  const { t } = useTranslation();
  const [drawingPath, setDrawingPath] = useState<LatLng[]>([]);
  const [isDrawingActive, setIsDrawingActive] = useState(false);

  // Refs mirror state so the ONE PanResponder (built once) always reads the
  // current values. The previous version recreated the responder on every
  // render and read it via `.current` mid-render — a race that dropped the
  // first touches and ran stale closures.
  const isDrawingRef = useRef(isDrawing);
  isDrawingRef.current = isDrawing;
  const isActiveRef = useRef(false);
  const pathRef = useRef<LatLng[]>([]);

  const setPath = useCallback(
    (next: LatLng[] | ((prev: LatLng[]) => LatLng[])) => {
      setDrawingPath((prev) => {
        const value = typeof next === 'function' ? (next as any)(prev) : next;
        pathRef.current = value;
        return value;
      });
    },
    [],
  );

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => isDrawingRef.current,
        onMoveShouldSetPanResponder: () => isDrawingRef.current,
        onPanResponderGrant: async (evt) => {
          if (!isDrawingRef.current || !mapRef.current) return;
          isActiveRef.current = true;
          setIsDrawingActive(true);
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
          const { locationX, locationY } = evt.nativeEvent;
          try {
            const c = await mapRef.current.coordinateForPoint({
              x: locationX,
              y: locationY,
            });
            if (c && isActiveRef.current) setPath([c]);
          } catch {
            /* off-map point */
          }
        },
        onPanResponderMove: async (evt) => {
          if (!isDrawingRef.current || !isActiveRef.current || !mapRef.current)
            return;
          const { locationX, locationY } = evt.nativeEvent;
          let c: LatLng | null = null;
          try {
            c = await mapRef.current.coordinateForPoint({
              x: locationX,
              y: locationY,
            });
          } catch {
            return;
          }
          if (!c || !isActiveRef.current) return;
          const prev = pathRef.current;
          if (prev.length === 0) {
            setPath([c]);
            return;
          }
          const last = prev[prev.length - 1];
          const dLat = c.latitude - last.latitude;
          const dLng = c.longitude - last.longitude;
          // ~>10 m before we record a new point (noise floor).
          if (dLat * dLat + dLng * dLng > 1e-8) {
            setPath((p) => [...p, c as LatLng]);
          }
        },
        onPanResponderRelease: () => {
          isActiveRef.current = false;
          setIsDrawingActive(false);
          if (pathRef.current.length > 2) {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(
              () => {},
            );
          }
        },
        onPanResponderTerminate: () => {
          isActiveRef.current = false;
          setIsDrawingActive(false);
        },
      }),
    [mapRef, setPath],
  );

  // Simplified, closed ring for rendering (memoised — no per-frame rebuild).
  const closedPath = useMemo(() => {
    if (drawingPath.length < 3) return drawingPath;
    const simplified = simplifyPath(drawingPath, 6);
    return [...simplified, simplified[0]];
  }, [drawingPath]);

  const liveAreaM2 = useMemo(
    () => (drawingPath.length >= 3 ? polygonAreaM2(drawingPath) : 0),
    [drawingPath],
  );

  const [invalidReason, setInvalidReason] = useState<string | null>(null);

  const handleStartDrawing = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    setPath([]);
    setInvalidReason(null);
    setIsDrawingActive(false);
    onDrawingChange(true);
  }, [onDrawingChange, setPath]);

  const handleStopDrawing = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setIsDrawingActive(false);
    onDrawingChange(false);
  }, [onDrawingChange]);

  const handleClear = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    setPath([]);
    setInvalidReason(null);
    setIsDrawingActive(false);
  }, [setPath]);

  const handleUndo = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setPath((prev) => prev.slice(0, -1));
    setInvalidReason(null);
  }, [setPath]);

  const handleApply = useCallback(() => {
    const simplified = simplifyPath(drawingPath, 6);
    const v = validatePolygon(simplified);
    if (!v.valid) {
      // Block invalid areas — never apply a self-crossing or accidental shape.
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(
        () => {},
      );
      setInvalidReason(v.reason ?? 'too_few_points');
      return;
    }
    setInvalidReason(null);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(
      () => {},
    );
    onApplyPolygon(simplified, { areaM2: v.areaM2, centroid: v.centroid });
    setPath([]);
    setIsDrawingActive(false);
    onDrawingChange(false);
  }, [drawingPath, onApplyPolygon, onDrawingChange, setPath]);

  const handleToggleMapType = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    onMapTypeChange?.(mapType === 'standard' ? 'satellite' : 'standard');
  }, [mapType, onMapTypeChange]);

  const path = closedPath;
  const canApply = drawingPath.length >= 3;

  return (
    <View style={styles.container}>
      <MapView
        ref={mapRef}
        style={styles.map}
        mapType={mapType}
        initialRegion={initialRegion}
        scrollEnabled={!isDrawing}
        zoomEnabled={!isDrawing}
        pitchEnabled={false}
        rotateEnabled={false}
        showsCompass={false}
        showsScale={false}
        toolbarEnabled={false}
        {...panResponder.panHandlers}
      >
        {/* Drawing Path */}
        {path.length >= 2 && (
          <>
            <Polyline
              coordinates={path}
              strokeColor={theme['color-temporary-primary']}
              strokeWidth={3}
              lineCap="round"
              lineJoin="round"
            />
            {path.length >= 3 && (
              <Polygon
                coordinates={path}
                fillColor={`${theme['color-temporary-primary']}20`}
                strokeWidth={0}
              />
            )}
          </>
        )}
      </MapView>

      {/* Small Top Controls */}
      <View style={styles.topControls}>
        {!isDrawing ? (
          <>
            <TouchableOpacity
              style={styles.controlButton}
              onPress={handleStartDrawing}
              activeOpacity={0.8}
            >
              <MaterialIcons name="edit" size={18} color="#222" />
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.controlButton}
              onPress={handleToggleMapType}
              activeOpacity={0.8}
            >
              <MaterialIcons
                name={mapType === 'standard' ? 'satellite' : 'map'}
                size={18}
                color="#222"
              />
            </TouchableOpacity>
          </>
        ) : (
          <>
            {drawingPath.length > 0 && (
              <TouchableOpacity
                style={styles.controlButton}
                onPress={handleUndo}
                activeOpacity={0.8}
              >
                <MaterialIcons name="undo" size={18} color="#222" />
              </TouchableOpacity>
            )}
            {drawingPath.length > 0 && (
              <TouchableOpacity
                style={styles.controlButton}
                onPress={handleClear}
                activeOpacity={0.8}
              >
                <MaterialIcons name="delete-outline" size={18} color="#222" />
              </TouchableOpacity>
            )}
            {canApply && (
              <TouchableOpacity
                style={[styles.controlButton, styles.applyButton]}
                onPress={handleApply}
                activeOpacity={0.8}
              >
                <MaterialIcons name="check" size={18} color="#FFF" />
              </TouchableOpacity>
            )}
            <TouchableOpacity
              style={styles.controlButton}
              onPress={handleStopDrawing}
              activeOpacity={0.8}
            >
              <MaterialIcons name="close" size={18} color="#222" />
            </TouchableOpacity>
          </>
        )}
      </View>

      {/* Drawing Hint — live area + explainable validation verdict */}
      {isDrawing && (
        <View
          style={[
            styles.hintContainer,
            invalidReason ? styles.hintContainerError : null,
          ]}
        >
          <Text style={styles.hintText}>
            {invalidReason
              ? invalidReason === 'self_intersecting'
                ? t(
                    'drawArea.invalid.selfIntersecting',
                    'The outline crosses itself — redraw a simple shape',
                  )
                : invalidReason === 'too_small'
                ? t('drawArea.invalid.tooSmall', 'Area too small — draw a larger region')
                : invalidReason === 'too_large'
                ? t('drawArea.invalid.tooLarge', 'Area too large — draw a smaller region')
                : t('drawArea.invalid.tooFew', 'Draw at least a triangle')
              : drawingPath.length === 0
              ? t('drawArea.hint.start', 'Drag to draw your area')
              : drawingPath.length < 3
              ? t('drawArea.hint.keepDrawing', 'Keep drawing…')
              : `${t('drawArea.hint.ready', 'Tap ✓ to apply')} · ${formatArea(liveAreaM2)}`}
          </Text>
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  map: {
    flex: 1,
  },
  topControls: {
    position: 'absolute',
    top: 16,
    right: 16,
    flexDirection: 'row',
    gap: 8,
    zIndex: 1000,
  },
  controlButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#FFFFFF',
    justifyContent: 'center',
    alignItems: 'center',
    ...Platform.select({
      ios: {
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.15,
        shadowRadius: 6,
      },
      android: {
        elevation: 4,
      },
    }),
  },
  applyButton: {
    backgroundColor: theme['color-temporary-primary'],
  },
  hintContainer: {
    position: 'absolute',
    bottom: 100,
    left: 16,
    right: 16,
    backgroundColor: 'rgba(0, 0, 0, 0.75)',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 20,
    alignItems: 'center',
  },
  hintContainerError: {
    backgroundColor: 'rgba(185, 28, 28, 0.92)',
  },
  hintText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
});

export default FreehandDrawingMap;

