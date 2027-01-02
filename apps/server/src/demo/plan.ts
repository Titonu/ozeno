import { CUSTOMERS, PRODUCTS, slugOf } from "./base.js";

/**
 * What PT Kayu Raya buys and sells over its history (specs/demo-company.spec.md §4 to §6), as data. A day
 * is counted back from today: day 30 is thirty days ago. The chapters turn this into dated steps.
 *
 * Two kinds of record are planned here. The showcase is written by hand: it holds the states section 6
 * promises. The routine fills the months before it from a random generator with a fixed seed, so every
 * build gets the same company. Stock is followed while planning, so nothing is sold before it arrived.
 */

export interface PlannedLine {
  readonly sku: string;
  /** Whole units, as decimal text. */
  readonly quantity: string;
}

export interface PlannedPurchase {
  readonly key: string;
  readonly supplier: string;
  readonly orderDay: number;
  readonly lines: readonly PlannedLine[];
  /** Left out, the order stays a draft until it is cancelled. */
  readonly confirmDay?: number;
  readonly receipts: readonly { readonly day: number; readonly line: number; readonly quantity: string }[];
  readonly billDay?: number;
  readonly payDay?: number;
  readonly cancelDay?: number;
}

export interface PlannedPayment {
  readonly day: number;
  readonly part: "all" | "half";
  /** The code of the bank or cash account. */
  readonly account: "1000" | "1010";
}

export interface PlannedSale {
  readonly key: string;
  readonly customer: string;
  readonly orderDay: number;
  readonly lines: readonly PlannedLine[];
  readonly confirmDay?: number;
  readonly deliveries: readonly { readonly day: number; readonly lineNo: number; readonly quantity: string }[];
  readonly invoiceDay?: number;
  /** Days the customer has to pay. */
  readonly terms?: number;
  readonly payments: readonly PlannedPayment[];
  readonly cancelDay?: number;
  readonly voidDay?: number;
}

/** A stock level the warehouse keeps: below `min` the product is low. */
export const STOCK_LEVELS: readonly { readonly sku: string; readonly min: string; readonly target: string; readonly multiple?: string }[] = [
  { sku: "CHR-JPR", min: "6", target: "24" },
  { sku: "FN-OIL", min: "6", target: "12" },
  { sku: "FN-SND", min: "6", target: "20", multiple: "10" },
  { sku: "FN-WAX", min: "5", target: "15" },
  { sku: "HW-HNG", min: "50", target: "150", multiple: "50" },
  { sku: "HW-SCR", min: "20", target: "60", multiple: "20" },
];

/** The two products section 6 promises under their level. Nothing in the plan restocks them. */
export const LOW_PRODUCTS: readonly string[] = ["FN-OIL", "FN-SND"];

export const WRITE_OFF = { sku: "CHR-BAR", quantity: "1", day: 44, reason: "Broken in transport" } as const;

const SUPPLIER_OF: Readonly<Record<string, readonly string[]>> = {
  "bengkel-ukir-pak-darto": ["CHR-JPR", "CHR-ARM", "CHR-BAR", "BNC-GDN"],
  "mebel-mitra-jepara": ["TBL-180", "TBL-120", "TBL-COF", "TBL-SID", "DSK-WRK"],
  "cv-jati-makmur": ["SHF-BK5", "CAB-TV", "BED-QN"],
  "ud-sumber-logam": ["HW-HNG", "HW-SCR", "HW-HDL", "HW-GLD"],
  "toko-cat-warna-alam": ["FN-WAX", "PK-WRP"],
};

/** What a routine order brings in of each product. Quantities are text or bigint, never a JavaScript number. */
const RESTOCK: Readonly<Record<string, string>> = { CHR: "8", TBL: "4", BNC: "3", DSK: "3", SHF: "3", CAB: "2", BED: "2", HW: "40", FN: "8", PK: "6" };
const restockOf = (sku: string): string => RESTOCK[sku.split("-")[0]!]!;

const FURNITURE = PRODUCTS.filter((product) => !/^(HW|FN|PK)-/.test(product.sku)).map((product) => product.sku);
const ORGANISATIONS = CUSTOMERS.filter((contact) => contact.kind === "organization").map((contact) => slugOf(contact.name));
const WALK_INS = CUSTOMERS.filter((contact) => contact.kind === "person").map((contact) => slugOf(contact.name));

/* ---- The showcase: each record is here for a state section 6 promises ---- */

const SHOWCASE_SALES: readonly PlannedSale[] = [
  // Invoiced 32 days ago on 14 days: the late customer, and the one who owes most.
  {
    key: "hotel",
    customer: "hotel-nusa-indah",
    orderDay: 38,
    lines: [{ sku: "CHR-JPR", quantity: "12" }, { sku: "TBL-180", quantity: "2" }, { sku: "CHR-ARM", quantity: "4" }],
    confirmDay: 37,
    deliveries: [{ day: 33, lineNo: 1, quantity: "12" }, { day: 33, lineNo: 2, quantity: "2" }, { day: 33, lineNo: 3, quantity: "4" }],
    invoiceDay: 32,
    terms: 14,
    payments: [],
  },
  // Late too, and the invoice whose payment was booked by mistake and reversed (the Books chapter).
  {
    key: "kafe",
    customer: "kafe-ruang-tengah",
    orderDay: 36,
    lines: [{ sku: "CHR-BAR", quantity: "6" }],
    confirmDay: 35,
    deliveries: [{ day: 31, lineNo: 1, quantity: "6" }],
    invoiceDay: 30,
    terms: 14,
    payments: [],
  },
  // Part paid.
  {
    key: "villa",
    customer: "villa-teratai-ubud",
    orderDay: 24,
    lines: [{ sku: "TBL-COF", quantity: "2" }, { sku: "BNC-GDN", quantity: "2" }],
    confirmDay: 23,
    deliveries: [{ day: 21, lineNo: 1, quantity: "2" }, { day: 21, lineNo: 2, quantity: "2" }],
    invoiceDay: 20,
    terms: 30,
    payments: [{ day: 9, part: "half", account: "1000" }],
  },
  // Invoiced and not due yet.
  {
    key: "resto",
    customer: "resto-dapur-ibu",
    orderDay: 13,
    lines: [{ sku: "TBL-120", quantity: "1" }, { sku: "CHR-JPR", quantity: "4" }],
    confirmDay: 12,
    deliveries: [{ day: 11, lineNo: 1, quantity: "1" }, { day: 11, lineNo: 2, quantity: "4" }],
    invoiceDay: 10,
    terms: 30,
    payments: [],
  },
  // Part delivered.
  {
    key: "pantai",
    customer: "penginapan-pantai-karang",
    orderDay: 9,
    lines: [{ sku: "BED-QN", quantity: "2" }, { sku: "TBL-SID", quantity: "4" }],
    confirmDay: 8,
    deliveries: [{ day: 6, lineNo: 1, quantity: "1" }],
    payments: [],
  },
  // Delivered and not invoiced.
  {
    key: "sekolah",
    customer: "sekolah-alam-lestari",
    orderDay: 8,
    lines: [{ sku: "SHF-BK5", quantity: "2" }, { sku: "TBL-SID", quantity: "4" }],
    confirmDay: 7,
    deliveries: [{ day: 5, lineNo: 1, quantity: "2" }, { day: 5, lineNo: 2, quantity: "4" }],
    payments: [],
  },
  // Confirmed, nothing delivered.
  { key: "garis", customer: "kantor-arsitek-garis", orderDay: 4, lines: [{ sku: "DSK-WRK", quantity: "3" }], confirmDay: 3, deliveries: [], payments: [] },
  // Cancelled before it was confirmed.
  { key: "galeri", customer: "galeri-rupa-jawa", orderDay: 15, lines: [{ sku: "CAB-TV", quantity: "1" }], deliveries: [], payments: [], cancelDay: 14 },
  // Invoiced at the counter, then the customer changed her mind: the voided invoice.
  { key: "ratna", customer: "ratna-kusuma", orderDay: 52, lines: [{ sku: "CAB-TV", quantity: "1" }], confirmDay: 52, deliveries: [], invoiceDay: 52, terms: 0, payments: [], voidDay: 50 },
  // Teak oil over the counter. These three bring it under its stock level.
  ...[90, 60, 33].map(
    (day, index): PlannedSale => ({
      key: `oil-${index + 1}`,
      customer: WALK_INS[index]!,
      orderDay: day,
      lines: [{ sku: "FN-OIL", quantity: "2" }],
      confirmDay: day,
      deliveries: [{ day, lineNo: 1, quantity: "2" }],
      invoiceDay: day,
      terms: 0,
      payments: [{ day, part: "all", account: "1010" }],
    }),
  ),
];

const SHOWCASE_PURCHASES: readonly PlannedPurchase[] = [
  // Confirmed, nothing received.
  { key: "desks", supplier: "mebel-mitra-jepara", orderDay: 5, lines: [{ sku: "DSK-WRK", quantity: "4" }], confirmDay: 4, receipts: [] },
  // Part received.
  { key: "beds", supplier: "cv-jati-makmur", orderDay: 12, lines: [{ sku: "BED-QN", quantity: "4" }], confirmDay: 11, receipts: [{ day: 8, line: 0, quantity: "2" }] },
  // Received and not billed.
  {
    key: "hardware",
    supplier: "ud-sumber-logam",
    orderDay: 10,
    lines: [{ sku: "HW-HDL", quantity: "60" }, { sku: "HW-GLD", quantity: "40" }],
    confirmDay: 9,
    receipts: [{ day: 7, line: 0, quantity: "60" }, { day: 7, line: 1, quantity: "40" }],
  },
  // Cancelled as a draft.
  { key: "wax", supplier: "toko-cat-warna-alam", orderDay: 26, lines: [{ sku: "FN-WAX", quantity: "10" }], receipts: [], cancelDay: 25 },
];

/* ---- The routine ---- */

/** A small random generator with a fixed seed (mulberry32): the same numbers on every machine. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const FIRST_DAY = 116;
/** Regular customers stop here, so that all their invoices are paid before the showcase starts to owe. */
const LAST_ACCOUNT_SALE_DAY = 42;

function routine(): { readonly purchases: readonly PlannedPurchase[]; readonly sales: readonly PlannedSale[] } {
  const random = generator(20_270_102);
  const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
  /** A count of days or lines. */
  const between = (low: number, high: number): number => low + Math.floor(random() * (high - low + 1));
  const units = (low: number, high: number): bigint => BigInt(between(low, high));

  const onHand = new Map(PRODUCTS.map((product) => [product.sku, BigInt(product.opening)]));
  // Kept back: what the showcase delivers or writes off, and each stock level's minimum.
  const keep = new Map<string, bigint>(STOCK_LEVELS.map((level) => [level.sku, BigInt(level.min)]));
  const hold = (sku: string, quantity: string): void => void keep.set(sku, (keep.get(sku) ?? 0n) + BigInt(quantity));
  for (const sale of SHOWCASE_SALES) {
    for (const delivery of sale.deliveries) {
      hold(sale.lines[delivery.lineNo - 1]!.sku, delivery.quantity);
    }
  }
  hold(WRITE_OFF.sku, WRITE_OFF.quantity);
  const free = (sku: string): bigint => onHand.get(sku)! - (keep.get(sku) ?? 0n);

  const purchases: PlannedPurchase[] = [];
  const sales: PlannedSale[] = [];
  const arriving = new Map<number, PlannedLine[]>();
  const suppliers = Object.keys(SUPPLIER_OF);

  for (let day = FIRST_DAY; day >= 2; day--) {
    for (const line of arriving.get(day) ?? []) {
      onHand.set(line.sku, onHand.get(line.sku)! + BigInt(line.quantity));
    }

    // About every sixth day one supplier is asked for what is lowest.
    if (day % 6 === 0 && day >= 24) {
      const supplier = suppliers[(day / 6) % suppliers.length]!;
      const lines = [...SUPPLIER_OF[supplier]!]
        .sort((a, b) => (free(a) === free(b) ? a.localeCompare(b) : free(a) < free(b) ? -1 : 1))
        .slice(0, between(1, 3))
        .map((sku) => ({ sku, quantity: restockOf(sku) }));
      const received = day - between(3, 5);
      const billed = received - between(1, 2);
      // Bills are paid two weeks or so after they come. The newest are still open, and not late.
      const paid = billed - between(9, 14);
      arriving.set(received, [...(arriving.get(received) ?? []), ...lines]);
      purchases.push({
        key: `routine-${purchases.length + 1}`,
        supplier,
        orderDay: day,
        lines,
        confirmDay: day,
        receipts: lines.map((line, index) => ({ day: received, line: index, quantity: line.quantity })),
        billDay: billed,
        ...(paid >= 10 ? { payDay: paid } : {}),
      });
    }

    const inStock = FURNITURE.filter((sku) => free(sku) >= 1n);
    const take = (sku: string, most: bigint): PlannedLine | undefined => {
      const quantity = most < free(sku) ? most : free(sku);
      if (quantity < 1n) {
        return undefined;
      }
      onHand.set(sku, onHand.get(sku)! - quantity);
      return { sku, quantity: quantity.toString() };
    };

    // A regular customer on account: delivered after a few days, invoiced then, paid within two weeks.
    if (day >= LAST_ACCOUNT_SALE_DAY && inStock.length >= 2 && random() < 0.2) {
      const [first, second] = [pick(inStock), pick(inStock)];
      const lines = [take(first, units(2, 5)), first === second ? undefined : take(second, units(1, 3))].filter((line) => line !== undefined);
      const delivered = day - between(2, 4);
      sales.push({
        key: `account-${sales.length + 1}`,
        customer: pick(ORGANISATIONS),
        orderDay: day,
        lines,
        confirmDay: day,
        deliveries: lines.map((line, index) => ({ day: delivered, lineNo: index + 1, quantity: line.quantity })),
        invoiceDay: delivered,
        terms: 14,
        payments: [{ day: delivered - between(6, 11), part: "all", account: "1000" }],
      });
    }

    // Someone walks into the showroom, pays and takes it along.
    if (random() < 0.3) {
      const furniture = inStock.filter((sku) => free(sku) >= 1n);
      const lines = [furniture.length > 0 ? take(pick(furniture), units(1, 2)) : undefined, random() < 0.25 ? take("FN-WAX", 1n) : undefined].filter((line) => line !== undefined);
      if (lines.length > 0) {
        sales.push({
          key: `counter-${sales.length + 1}`,
          customer: pick(WALK_INS),
          orderDay: day,
          lines,
          confirmDay: day,
          deliveries: lines.map((line, index) => ({ day, lineNo: index + 1, quantity: line.quantity })),
          invoiceDay: day,
          terms: 0,
          payments: [{ day, part: "all", account: "1010" }],
        });
      }
    }
  }
  return { purchases, sales };
}

const ROUTINE = routine();

export const PURCHASES: readonly PlannedPurchase[] = [...ROUTINE.purchases, ...SHOWCASE_PURCHASES];
export const SALES: readonly PlannedSale[] = [...ROUTINE.sales, ...SHOWCASE_SALES];

const costOf = new Map(PRODUCTS.map((product) => [product.sku, product.cost]));
const nameOf = new Map(PRODUCTS.map((product) => [product.sku, product.name]));

/** What Kayu Raya pays for one, in whole rupiah. */
export const buyPrice = (sku: string): string => costOf.get(sku)!;
/** What it sells one for: the cost and 60% more, rounded to 50,000 rupiah. */
export const sellPrice = (sku: string): string => (((BigInt(costOf.get(sku)!) * 16n) / 10n + 25_000n) / 50_000n * 50_000n).toString();
export const productName = (sku: string): string => nameOf.get(sku)!;

/** 11%, on sales and on purchases. */
export const TAX_BPS = 1100;
