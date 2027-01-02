import { and, asc, eq, sql } from "drizzle-orm";
import { containsText, inCompany, paging, type OzenoDb, type Page, type PageRequest } from "@ozeno/kernel/db";
import { canonicalQuantity, type Scope } from "./load.js";
import { locations, products, stockMoves, stockReservations } from "./tables.js";

/** Paged lists (specs/mcp-server.spec.md §4). None holds a cost. */

export interface ListedProduct {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly uom: string;
  readonly isActive: boolean;
}

/** By code. */
export async function pageProducts(db: OzenoDb, ctx: Scope, filter: PageRequest & { readonly search?: string | undefined; readonly isActive?: boolean | undefined }): Promise<Page<ListedProduct>> {
  const pages = paging("product", [[products.sku, "text"]], "asc", filter);
  const rows = await db
    .select({ id: products.id, sku: products.sku, name: products.name, uom: products.uom, isActive: products.isActive, position: pages.position })
    .from(products)
    .where(and(inCompany(products, ctx), containsText([products.sku, products.name], filter.search), filter.isActive === undefined ? undefined : eq(products.isActive, filter.isActive), pages.after))
    .orderBy(...pages.orderBy)
    .limit(pages.limit);
  return pages.page(rows);
}

export interface ListedStock {
  readonly productId: string;
  readonly sku: string;
  readonly product: string;
  readonly uom: string;
  readonly locationId: string;
  readonly location: string;
  readonly onHand: string;
  readonly reserved: string;
  readonly available: string;
}

/**
 * Every product in every active place of the company's own, by product code. A place with nothing in it is
 * listed too, because goods can go there, except a warehouse that only holds other places.
 */
export async function pageStock(db: OzenoDb, ctx: Scope, filter: PageRequest & { readonly search?: string | undefined; readonly productId?: string | undefined }): Promise<Page<ListedStock>> {
  const pages = paging("stock", [[products.sku, "text"], [locations.code, "text"]], "asc", filter);
  const onHand = sql<string>`(SELECT COALESCE(sum(CASE WHEN m.dest_location_id = ${locations.id} THEN m.quantity ELSE 0 END)
                                         - sum(CASE WHEN m.source_location_id = ${locations.id} THEN m.quantity ELSE 0 END), 0)
      FROM ${stockMoves} m
     WHERE m.tenant_id = ${ctx.tenantId} AND m.company_id = ${ctx.companyId} AND m.product_id = ${products.id}
       AND ${locations.id} IN (m.source_location_id, m.dest_location_id))`;
  const reserved = sql<string>`(SELECT COALESCE(sum(r.quantity), 0) FROM ${stockReservations} r
     WHERE r.tenant_id = ${ctx.tenantId} AND r.company_id = ${ctx.companyId} AND r.product_id = ${products.id}
       AND r.location_id = ${locations.id} AND r.status = 'active')`;
  const holdsPlaces = sql`EXISTS (SELECT 1 FROM ${locations} inner_place
     WHERE inner_place.tenant_id = ${ctx.tenantId} AND inner_place.company_id = ${ctx.companyId} AND inner_place.parent_location_id = ${locations.id})`;
  const rows = await db
    .select({
      productId: products.id,
      sku: products.sku,
      product: products.name,
      uom: products.uom,
      locationId: locations.id,
      location: locations.name,
      onHand: sql<string>`${onHand}::text`,
      reserved: sql<string>`${reserved}::text`,
      available: sql<string>`(${onHand} - ${reserved})::text`,
      position: pages.position,
    })
    .from(products)
    .innerJoin(locations, and(inCompany(locations, ctx), eq(locations.type, "internal"), eq(locations.isActive, true)))
    .where(
      and(
        inCompany(products, ctx),
        containsText([products.sku, products.name, locations.name], filter.search),
        filter.productId === undefined ? undefined : eq(products.id, filter.productId),
        sql`(NOT ${holdsPlaces} OR ${onHand} <> 0 OR ${reserved} <> 0)`,
        pages.after,
      ),
    )
    .orderBy(...pages.orderBy)
    .limit(pages.limit);
  const { rows: shown, ...rest } = pages.page(rows);
  return {
    ...rest,
    rows: shown.map((row) => ({ ...row, onHand: canonicalQuantity(row.onHand), reserved: canonicalQuantity(row.reserved), available: canonicalQuantity(row.available) })),
  };
}

/** The places goods from suppliers come from. */
export async function listSupplierPlaces(db: OzenoDb, ctx: Scope): Promise<readonly { readonly id: string; readonly name: string }[]> {
  return db
    .select({ id: locations.id, name: locations.name })
    .from(locations)
    .where(and(inCompany(locations, ctx), eq(locations.type, "vendor"), eq(locations.isActive, true)))
    .orderBy(asc(locations.code));
}
