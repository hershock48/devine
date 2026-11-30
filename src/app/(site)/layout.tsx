import type { Metadata } from "next";
import { CartProvider } from "@/components/Cart";
import { CatalogProvider } from "@/components/CatalogContext";
import { getCatalog, livePath } from "@/lib/catalog-live";
import { hasAnyPhoto } from "@/lib/order";
import { Header, Footer } from "@/components/Chrome";
import { SeasonBand } from "@/components/Season";
import { BreezeOnLoad } from "@/components/Logo";
import { site } from "@/lib/site";
import { currentSeasonal } from "@/lib/seasons";
import { CANONICAL_HOST, OG_IMAGE, localBusinessJsonLd } from "@/lib/seo";

/**
 * PER REQUEST, DELIBERATELY. The demo turns with the calendar (lib/seasons.ts),
 * and glaze.md's failure log is specific about what happens when a
 * date-dependent page gets cached: new Date() froze at build time and printed
 * "taking orders for 2027", and request-triggered revalidation lets a quiet
 * site age indefinitely. So the whole demo tree renders per request. The cost
 * is server rendering on routes that used to be static; the alternative is a
 * site that is sometimes wrong about what season it is, which is the one thing
 * this feature must never be.
 */
export const dynamic = "force-dynamic";

/**
 * The concept site's chrome.
 *
 * title.template gives every route its own title without repeating the shop name in
 * each file. Their current site has four different spellings of their own name across
 * eight page titles, which is the first finding in the proposal. One template makes
 * that impossible here.
 */
export const metadata: Metadata = {
  metadataBase: new URL(CANONICAL_HOST),
  title: {
    default: `${site.name} · Florist in ${site.town}`,
    template: `%s · ${site.name}`,
  },
  description:
    "A full-service, independently owned flower and plant shop in Marshall, Michigan. Fresh arrangements, weddings, sympathy flowers and same-day local delivery.",

  /*
    CANONICAL, ONE LINE, EVERY ROUTE. "./" resolves against metadataBase and the
    CURRENT path, so each of the 74 routes ends up canonical to itself without a
    single per-page declaration. Writing it per page would mean 74 chances to
    point one at the wrong URL.
  */
  alternates: { canonical: "./" },

  /*
    THE CARD IS DECLARED EXACTLY ONCE, HERE, AND NO PAGE MAY OVERRIDE IT.

    link-cards.md names the trap: "Next.js does not deep-merge openGraph. A page
    that defines its own openGraph block replaces the parent's wholesale,
    including the image." One sub-page adding an openGraph.title silently drops
    the card for that route. So pages set `title` and `description` only — both
    of which merge independently — and the image lives here for all of them.

    The image is THEIRS, not ours. link-cards.md's two-card table: the proposal
    card at /pitch/devine/og.jpg wears Glazed Web's argument in Glazed Web's
    colours, and the shop's card wears the client's brand entirely, because
    this is their site and should look like it in every surface including
    this one.
  */
  openGraph: {
    type: "website",
    siteName: site.name,
    title: `${site.name} · Florist in ${site.town}`,
    description: `Flowers, plants and gifts arranged by hand in ${site.town}. Delivered across ${site.region}.`,
    url: "./",
    images: [
      {
        url: OG_IMAGE,
        width: 1200,
        height: 630,
        alt: `${site.name}, a flower and plant shop in ${site.town}.`,
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: `${site.name} · Florist in ${site.town}`,
    description: `Flowers, plants and gifts arranged by hand in ${site.town}.`,
    images: [OG_IMAGE],
  },
};

export default async function DemoLayout({ children }: { children: React.ReactNode }) {
  const catalog = await getCatalog();
  // WHAT THE CART NEEDS, NOT THE WHOLE CATALOG: the menu only (an off-menu
  // design is dropped from the cart anyway), no harvest image path, and a
  // description only where the botanical print still has to draw from it.
  // The full list rode along in every page at first: 25KB of HTML a phone
  // had to parse before the first paint, for a cart that reads four fields.
  const forCart = catalog.menu.map((p) => ({ ...p, img: "", desc: hasAnyPhoto(p) ? "" : p.desc }));
  const { season, holiday: due } = await currentSeasonal();
  // A line about a shelf (Christmas, her Seasonal designs) says its other
  // words while the shelf has nothing on it.
  const holiday = due?.shelf && due.otherwise && !catalog.shopCatBySlug.has(due.shelf) ? { ...due, ...due.otherwise } : due;
  return (
    <CatalogProvider products={forCart}>
    <CartProvider products={forCart}>
      {/*
        data-season is the seasonal palette's only hook: globals.css repoints the
        one accent token under it, so every hover and accent in the demo turns
        with the year while the workroom and the proposal, outside this wrapper,
        never change. A div rather than an attribute on <body> because the root
        layout is shared with both of those.
      */}
      <div data-season={season.slug}>
        {/* First tab stop on every page. The header carries a logo, five nav items, a
            delivery line, a phone number and a cart, so a keyboard user reaching the
            actual page otherwise tabs through nine controls on every single route. */}
        <a className="skip" href="#main">
          Skip to content
        </a>
        <Header />
        {/* The flower holidays, as they come. Renders nothing most of the year. */}
        <SeasonBand holiday={holiday ? { ...holiday, cta: { ...holiday.cta, path: livePath(catalog, holiday.cta.path) } } : null} />
        {/*
          LocalBusiness, from lib/site.ts rather than typed out, so it cannot drift
          from what the pages print. launch.md asks for it on the homepage; it costs
          nothing to carry on every route and means a crawler that lands anywhere
          finds the shop's hours and address.
        */}
        <script
          type="application/ld+json"
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{ __html: JSON.stringify(localBusinessJsonLd()) }}
        />
        <main id="main">{children}</main>
        <Footer />
        {/* Arms the logo animation. Renders nothing; see components/Logo.tsx for why
            the animation is opt-in rather than the default state. */}
        <BreezeOnLoad />
      </div>
    </CartProvider>
    </CatalogProvider>
  );
}
