import { Linking } from "react-native";
import {
  MESKENY_WEB_ORIGIN,
  buildPropertySaleDeepLink,
} from "./propertySaleShare";

/**
 * Every kind of listing Meskeny can share. The deep-link path per kind must
 * stay in sync with navigation/LinkingConfiguration.ts so an incoming
 * meskeny.com link resolves to the right screen after the app mounts.
 *   sale → /property-sale/:id  → PropertySaleDetails
 *   rent → /property/:id       → PropertyDetails
 *   land → /land/:id           → LandmarkDetails
 */
export type ListingKind = "sale" | "rent" | "land";

export function buildRentalDeepLink(id: number): string {
  return `${MESKENY_WEB_ORIGIN}/property/${id}`;
}

export function buildLandmarkDeepLink(id: number): string {
  return `${MESKENY_WEB_ORIGIN}/land/${id}`;
}

/** meskeny.com share link for any listing kind. */
export function buildListingDeepLink(kind: ListingKind, id: number): string {
  switch (kind) {
    case "sale":
      return buildPropertySaleDeepLink(id);
    case "land":
      return buildLandmarkDeepLink(id);
    case "rent":
    default:
      return buildRentalDeepLink(id);
  }
}

/** Caption used for text shares: title line + the meskeny.com deep link. */
export function buildListingShareCaption(args: {
  kind: ListingKind;
  id: number;
  title?: string | null;
  greeting?: string | null;
}): string {
  const link = buildListingDeepLink(args.kind, args.id);
  const parts: string[] = [];
  const greeting = args.greeting?.trim();
  const title = args.title?.trim();
  if (greeting) parts.push(greeting);
  if (title) parts.push(title);
  parts.push(link);
  return parts.join("\n");
}

/**
 * Opens WhatsApp straight to a contact's number, pre-filled with the listing
 * caption (title + meskeny.com deep link). WhatsApp renders the listing photo
 * automatically as a rich link preview once meskeny.com serves Open Graph tags
 * for the link (see web/.well-known + the OG page bundle). When no number is
 * available it opens WhatsApp's chooser with the same text so the user picks a
 * chat. Returns false if WhatsApp / the URL could not be opened.
 */
export async function openListingWhatsApp(args: {
  phone?: string | null;
  kind: ListingKind;
  id: number;
  title?: string | null;
  greeting?: string | null;
}): Promise<boolean> {
  const caption = buildListingShareCaption({
    kind: args.kind,
    id: args.id,
    title: args.title,
    greeting: args.greeting,
  });
  const text = encodeURIComponent(caption);
  const digits = String(args.phone ?? "").replace(/\D/g, "");
  const url = digits
    ? `https://wa.me/${digits}?text=${text}`
    : `https://wa.me/?text=${text}`;
  try {
    await Linking.openURL(url);
    return true;
  } catch {
    return false;
  }
}
