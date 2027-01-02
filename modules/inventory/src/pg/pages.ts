import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { loadLedger } from "@ozeno/accounting/pg";
import { containsText, inCompany, outer, paging, type OzenoDb, type Page, type PageRequest } from "@ozeno/kernel/db";
import type { ValuationLayer } from "../index.js";
import { canonicalQuantity, loadedLayer, type Scope } from "./load.js";
import { locations, products, stockMoves, stockReservations, valuationLayers } from "./tables.js";

/** Paged lists (specs/mcp-server.spec.md §4). None holds a cost. */

export interface ListedProduct {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly uom: string;
  readonly isActive: boolean;
}

type ProductFilter = PageRequest & { readonly search?: string | undefined; readonly isActive?: boolean | undefined };

/** What is in one place of one product, all moves in less all moves out. The rows around it name the product and the place. */
const onHandAt = (ctx: Scope) => sql<string>`(SELECT COALESCE(sum(CASE WHEN m.dest_location_id = ${outer(locations.id)} THEN m.quantity ELSE 0 END)
                                         - sum(CASE WHEN m.source_location_id = ${outer(locations.id)} THEN m.quantity ELSE 0 END), 0)
      FROM ${stockMoves} m
     WHERE m.tenant_id = ${ctx.tenantId} AND m.company_id = ${ctx.companyId} AND m.product_id = ${outer(products.id)}
       AND ${outer(locations.id)} IN (m.source_location_id, m.dest_location_id))`;
const reservedAt = (ctx: Scope) => sql<string>`(SELECT COALESCE(sum(r.quantity), 0) FROM ${stockReservations} r
     WHERE r.tenant_id = ${ctx.tenantId} AND r.company_id = ${ctx.companyId} AND r.product_id = ${outer(products.id)}
       AND r.location_id = ${outer(locations.id)} AND r.status = 'active')`;
/** The company's own places that are in use. */
const ownPlaces = (ctx: Scope) => and(inCompany(locations, ctx), eq(locations.type, "internal"), eq(locations.isActive, true));

/** Which products a page holds, and in what order. Both reads below share it, so people and agents get the same rows. */
function productPaging(ctx: Scope, filter: ProductFilter) {
  const pages = paging("product", [[products.sku, "text"]], "asc", filter);
  return { pages, where: and(inCompany(products, ctx), containsText([products.sku, products.name], filter.search), filter.isActive === undefined ? undefined : eq(products.isActive, filter.isActive), pages.after) };
}

/** By code. */
export async function pageProducts(db: OzenoDb, ctx: Scope, filter: ProductFilter): Promise<Page<ListedProduct>> {
  const { pages, where } = productPaging(ctx, filter);
  const rows = await db
    .select({ id: products.id, sku: products.sku, name: products.name, uom: products.uom, isActive: products.isActive, position: pages.position })
    .from(products)
    .where(where)
    .orderBy(...pages.orderBy)
    .limit(pages.limit);
  return pages.page(rows);
}

export interface ProductCard extends ListedProduct {
  readonly costingMethod: string;
  readonly barcode?: string;
}

/**
 * The same rows as the Inventory page shows them, for signed-in people. `inStock` keeps the products that
 * can be taken from a place now. It holds no cost.
 */
export async function pageProductCards(db: OzenoDb, ctx: Scope, filter: ProductFilter & { readonly inStock?: boolean | undefined }): Promise<Page<ProductCard>> {
  const { pages, where } = productPaging(ctx, filter);
  const somewhere = sql`EXISTS (SELECT 1 FROM ${locations} WHERE ${ownPlaces(ctx)} AND ${onHandAt(ctx)} - ${reservedAt(ctx)} <> 0)`;
  const { rows, ...rest } = pages.page(
    await db
      .select({ id: products.id, sku: products.sku, name: products.name, uom: products.uom, costingMethod: products.costingMethod, barcode: products.barcode, isActive: products.isActive, position: pages.position })
      .from(products)
      .where(and(where, filter.inStock === undefined ? undefined : filter.inStock ? somewhere : sql`NOT ${somewhere}`))
      .orderBy(...pages.orderBy)
      .limit(pages.limit),
  );
  return { ...rest, rows: rows.map(({ barcode, ...row }) => ({ ...row, ...(barcode === null ? {} : { barcode }) })) };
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
  const onHand = onHandAt(ctx);
  const reserved = reservedAt(ctx);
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
    .innerJoin(locations, ownPlaces(ctx))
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

export type StockPlace = Pick<ListedStock, "locationId" | "location" | "available">;

/** Where each of these products can be taken from now, by place code. A product that is nowhere has no entry. */
export async function findStockPlaces(db: OzenoDb, ctx: Scope, productIds: readonly string[]): Promise<ReadonlyMap<string, readonly StockPlace[]>> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) {
    return new Map();
  }
  const available = sql<string>`(${onHandAt(ctx)} - ${reservedAt(ctx)})`;
  const rows = await db
    .select({ productId: products.id, locationId: locations.id, location: locations.name, available: sql<string>`${available}::text` })
    .from(products)
    .innerJoin(locations, ownPlaces(ctx))
    .where(and(inCompany(products, ctx), inArray(products.id, ids), sql`${available} <> 0`))
    .orderBy(sql`${locations.code} COLLATE "C"`, asc(locations.id));
  const places = new Map<string, StockPlace[]>();
  for (const { productId, ...place } of rows) {
    places.set(productId, [...(places.get(productId) ?? []), { ...place, available: canonicalQuantity(place.available) }]);
  }
  return places;
}

export interface ListedLayer {
  readonly layer: ValuationLayer;
  readonly sku: string;
  readonly product: string;
}

/** What is left of each receipt and what it cost, by product code, then oldest first. Only for those who may see costs. */
export async function pageCostLayers(db: OzenoDb, ctx: Scope, filter: PageRequest & { readonly search?: string | undefined }): Promise<Page<ListedLayer>> {
  const ledger = await loadLedger(db, ctx);
  const pages = paging("cost_layer", [[products.sku, "text"], [valuationLayers.receivedDate, "date"], [valuationLayers.seq, "bigint"]], "asc", filter);
  const { rows, ...rest } = pages.page(
    await db
      .select({ row: valuationLayers, sku: products.sku, product: products.name, position: pages.position })
      .from(valuationLayers)
      .innerJoin(products, and(inCompany(products, ctx), eq(products.id, valuationLayers.productId)))
      .where(and(inCompany(valuationLayers, ctx), containsText([products.sku, products.name], filter.search), pages.after))
      .orderBy(...pages.orderBy)
      .limit(pages.limit),
  );
  return { ...rest, rows: rows.map(({ row, sku, product }) => ({ layer: loadedLayer(row, ledger, ctx), sku, product })) };
}
