import React from "react";
import {
  View,
  Text,
  Image,
  Pressable,
  StyleSheet,
  StyleProp,
  ViewStyle,
} from "react-native";
import {
  Certificate,
  MagnifyingGlass,
  CaretRight,
} from "phosphor-react-native";
import { useTranslation } from "react-i18next";

/**
 * MeskenyGPTHelpBanner — a clean, Airbnb-level promo card that invites the user
 * to search properties or get help with official government real-estate papers.
 * Tapping it opens MeskenyGPT. Reused on the feed and the sale-details screen.
 */
const MeskenyGPTHelpBanner: React.FC<{
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
}> = ({ onPress, style }) => {
  const { t } = useTranslation();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [C.card, pressed && C.pressed, style]}
    >
      <View style={C.top}>
        <View style={C.logoTile}>
          <Image
            source={require("../assets/logo.png")}
            style={C.logo}
            resizeMode="contain"
          />
        </View>

        <View style={C.copy}>
          <Text style={C.title} numberOfLines={1}>
            {t("gptBanner.title", "Need any help?")}
          </Text>
          <Text style={C.subtitle} numberOfLines={2}>
            {t(
              "gptBanner.subtitle",
              "Find a home, or get help with official property papers."
            )}
          </Text>
        </View>

        {/* Two official government logos */}
        <View style={C.govBadges}>
          <View style={C.govBadge}>
            <Image
              source={require("../assets/gov/Mnstr.png")}
              style={C.govLogo}
              resizeMode="contain"
            />
          </View>
          <View style={[C.govBadge, C.govBadgeOverlap]}>
            <Image
              source={require("../assets/gov/DGDPE.webp")}
              style={C.govLogo}
              resizeMode="contain"
            />
          </View>
        </View>
      </View>

      <View style={C.actions}>
        <View style={C.pill}>
          <MagnifyingGlass size={14} color={INK} weight="bold" />
          <Text style={C.pillText}>
            {t("gptBanner.searchHome", "Search a home")}
          </Text>
        </View>
        <View style={C.pill}>
          <Certificate size={14} color={INK} weight="bold" />
          <Text style={C.pillText}>
            {t("gptBanner.govPapers", "Gov papers")}
          </Text>
        </View>
        <View style={C.spacer} />
        <View style={C.cta}>
          <CaretRight size={16} color="#FFFFFF" weight="bold" />
        </View>
      </View>
    </Pressable>
  );
};

const INK = "#1A1A1A";
const SUB = "#717171";

const C = StyleSheet.create({
  card: {
    backgroundColor: "#FFFFFF",
    borderRadius: 16,
    borderWidth: 1,
    borderColor: "#ECECEC",
    padding: 14,
    gap: 12,
    shadowColor: "#000",
    shadowOpacity: 0.05,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 2,
  },
  pressed: { opacity: 0.92, transform: [{ scale: 0.995 }] },
  top: { flexDirection: "row", alignItems: "center", gap: 12 },
  logoTile: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: "#F5F5F5",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  logo: { width: 30, height: 30 },
  copy: { flex: 1, minWidth: 0 },
  title: {
    fontSize: 15.5,
    fontWeight: "700",
    color: INK,
    letterSpacing: -0.3,
  },
  subtitle: {
    fontSize: 12.5,
    color: SUB,
    lineHeight: 17,
    marginTop: 2,
  },
  govBadges: { flexDirection: "row", alignItems: "center" },
  govBadge: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: "#FFFFFF",
    borderWidth: 1,
    borderColor: "#ECECEC",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    shadowColor: "#000",
    shadowOpacity: 0.06,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  govBadgeOverlap: { marginLeft: -8 },
  govLogo: { width: 24, height: 24 },
  actions: { flexDirection: "row", alignItems: "center", gap: 8 },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 7,
    paddingHorizontal: 11,
    borderRadius: 999,
    backgroundColor: "#F5F5F5",
  },
  pillText: { fontSize: 12.5, fontWeight: "600", color: INK },
  spacer: { flex: 1 },
  cta: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: INK,
    alignItems: "center",
    justifyContent: "center",
  },
});

export default MeskenyGPTHelpBanner;
