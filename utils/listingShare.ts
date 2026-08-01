import { Linking, Share } from "react-native";
import * as FileSystem from "expo-file-system/legacy";
import {
  MESKENY_WEB_ORIGIN,
  buildPropertySaleDeepLink,
  slugifyTitle,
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

function withSlug(base: string, id: number, title?: string | null): string {
  const slug = slugifyTitle(title);
  return `${base}/${slug ? `${id}-${slug}` : id}`;
}

export function buildRentalDeepLink(id: number, title?: string | null): string {
  return withSlug(`${MESKENY_WEB_ORIGIN}/property`, id, title);
}

export function buildLandmarkDeepLink(
  id: number,
  title?: string | null,
): string {
  return withSlug(`${MESKENY_WEB_ORIGIN}/land`, id, title);
}

/** meskeny.com share link for any listing kind (slugged when a title is given). */
export function buildListingDeepLink(
  kind: ListingKind,
  id: number,
  title?: string | null,
): string {
  switch (kind) {
    case "sale":
      return buildPropertySaleDeepLink(id, title);
    case "land":
      return buildLandmarkDeepLink(id, title);
    case "rent":
    default:
      return buildRentalDeepLink(id, title);
  }
}

/** Caption used for text shares: title line + the meskeny.com deep link. */
export function buildListingShareCaption(args: {
  kind: ListingKind;
  id: number;
  title?: string | null;
  greeting?: string | null;
}): string {
  const link = buildListingDeepLink(args.kind, args.id, args.title);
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

/**
 * The generic "Share" action (system share sheet) for any listing. ALWAYS
 * carries the meskeny.com deep link in the caption, and attaches the listing's
 * first image when one is available (downloaded to a local file so the picture
 * itself is shared, not just its URL). Use this for the plain share button —
 * the branded "share card" is a separate flow that renders its own image.
 */
export async function shareListing(args: {
  kind: ListingKind;
  id: number;
  title?: string | null;
  imageUrl?: string | null;
}): Promise<void> {
  const message = buildListingShareCaption({
    kind: args.kind,
    id: args.id,
    title: args.title,
  });

  let localUri: string | undefined;
  const img = args.imageUrl?.trim();
  if (img && /^https?:\/\//i.test(img)) {
    try {
      const clean = img.split("?")[0];
      const ext = clean.split(".").pop()?.toLowerCase();
      const safeExt = ext && ext.length <= 4 ? ext : "jpg";
      const target = `${FileSystem.cacheDirectory}share-${args.kind}-${args.id}.${safeExt}`;
      const res = await FileSystem.downloadAsync(img, target);
      if (res?.uri) localUri = res.uri;
    } catch {
      // fall back to a text-only share (still has the link)
    }
  }

  try {
    await Share.share(localUri ? { url: localUri, message } : { message });
  } catch {
    // user cancelled
  }
}
