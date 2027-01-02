import { z } from "zod";
import { DEMO_COMPANY } from "./cast.js";
import { daysBefore, HISTORY_DAYS, yearOf } from "./dates.js";
import { demoId } from "./ids.js";
import type { Read, Step } from "./runner.js";

/**
 * The Base chapter (specs/demo-company.spec.md §4): setup, accounts, contacts, products and what the
 * company already had on the day its history starts. Amounts are whole rupiah.
 */

const accountRows = z.object({ rows: z.array(z.object({ id: z.string(), code: z.string() })) });

/** The id of an account by its code. Setup assigns these ids, so they differ between builds. */
export async function accountId(read: Read, code: string): Promise<string> {
  const { rows } = accountRows.parse(await read("accounting.account.list", { search: code, limit: 100 }));
  const found = rows.find((row) => row.code === code);
  if (found === undefined) {
    throw new Error(`The demo expected an account with code ${code}`);
  }
  return found.id;
}

export const contactId = (slug: string): string => demoId(`contact/${slug}`);
export const productId = (sku: string): string => demoId(`product/${sku}`);

export const slugOf = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

interface Contact {
  readonly name: string;
  readonly kind: "organization" | "person";
  readonly email?: string;
}

export const CUSTOMERS: readonly Contact[] = [
  { name: "Hotel Nusa Indah", kind: "organization", email: "purchasing@hotelnusaindah.example" },
  { name: "Kopi Senja", kind: "organization", email: "halo@kopisenja.example" },
  { name: "Villa Teratai Ubud", kind: "organization", email: "manager@villateratai.example" },
  { name: "Resto Dapur Ibu", kind: "organization", email: "owner@dapuribu.example" },
  { name: "Kantor Arsitek Garis", kind: "organization", email: "studio@garis.example" },
  { name: "Penginapan Pantai Karang", kind: "organization", email: "front@pantaikarang.example" },
  { name: "Kafe Ruang Tengah", kind: "organization", email: "halo@ruangtengah.example" },
  { name: "Sekolah Alam Lestari", kind: "organization", email: "tata.usaha@alamlestari.example" },
  { name: "Galeri Rupa Jawa", kind: "organization", email: "info@rupajawa.example" },
  { name: "Toko Perabot Sentosa", kind: "organization", email: "order@perabotsentosa.example" },
  { name: "Ratna Kusuma", kind: "person" },
  { name: "Hendra Gunawan", kind: "person" },
  { name: "Maya Anggraini", kind: "person" },
  { name: "Yoga Pratama", kind: "person" },
  { name: "Lina Susanti", kind: "person" },
  { name: "Fajar Nugroho", kind: "person" },
  { name: "Putri Maharani", kind: "person" },
  { name: "Bayu Saputra", kind: "person" },
];

export const SUPPLIERS: readonly Contact[] = [
  { name: "CV Jati Makmur", kind: "organization", email: "sales@jatimakmur.example" },
  { name: "Bengkel Ukir Pak Darto", kind: "organization", email: "darto@ukirdarto.example" },
  { name: "UD Sumber Logam", kind: "organization", email: "order@sumberlogam.example" },
  { name: "Toko Cat Warna Alam", kind: "organization", email: "toko@warnaalam.example" },
  { name: "Mebel Mitra Jepara", kind: "organization", email: "admin@mitrajepara.example" },
  { name: "Ekspedisi Lintas Jawa", kind: "organization", email: "cs@lintasjawa.example" },
  { name: "Griya Sewa Workshop", kind: "organization", email: "sewa@griyasewa.example" },
];

/** The record `build.ts` looks for to know that a company already holds the demo. */
export const MARKER_CONTACT = { id: contactId(slugOf(CUSTOMERS[0]!.name)), name: CUSTOMERS[0]!.name };

interface Product {
  readonly sku: string;
  readonly name: string;
  readonly uom: string;
  readonly costingMethod: "fifo" | "avco";
  /** What one cost, in whole rupiah. Text, as every amount is: money is never a JavaScript number. */
  readonly cost: string;
  /** On hand when the history starts, as decimal text. "0" means none. */
  readonly opening: string;
}

export const PRODUCTS: readonly Product[] = [
  { sku: "CHR-JPR", name: "Jepara dining chair", uom: "unit", costingMethod: "fifo", cost: "1150000", opening: "24" },
  { sku: "CHR-ARM", name: "Teak armchair", uom: "unit", costingMethod: "fifo", cost: "1900000", opening: "8" },
  { sku: "CHR-BAR", name: "Bar stool", uom: "unit", costingMethod: "fifo", cost: "780000", opening: "12" },
  { sku: "TBL-180", name: "Dining table 180 cm", uom: "unit", costingMethod: "fifo", cost: "5400000", opening: "5" },
  { sku: "TBL-120", name: "Dining table 120 cm", uom: "unit", costingMethod: "fifo", cost: "3600000", opening: "4" },
  { sku: "TBL-COF", name: "Coffee table", uom: "unit", costingMethod: "fifo", cost: "1650000", opening: "6" },
  { sku: "TBL-SID", name: "Side table", uom: "unit", costingMethod: "fifo", cost: "720000", opening: "10" },
  { sku: "BNC-GDN", name: "Garden bench", uom: "unit", costingMethod: "fifo", cost: "2300000", opening: "4" },
  { sku: "SHF-BK5", name: "Bookshelf, five shelves", uom: "unit", costingMethod: "fifo", cost: "2850000", opening: "3" },
  { sku: "CAB-TV", name: "TV cabinet", uom: "unit", costingMethod: "fifo", cost: "3200000", opening: "2" },
  { sku: "BED-QN", name: "Queen bed frame", uom: "unit", costingMethod: "fifo", cost: "6100000", opening: "2" },
  { sku: "DSK-WRK", name: "Writing desk", uom: "unit", costingMethod: "fifo", cost: "2450000", opening: "0" },
  { sku: "HW-HNG", name: "Brass hinge", uom: "pair", costingMethod: "avco", cost: "38000", opening: "120" },
  { sku: "HW-SCR", name: "Wood screws, box of 200", uom: "box", costingMethod: "avco", cost: "46000", opening: "40" },
  { sku: "HW-HDL", name: "Drawer handle, brass", uom: "unit", costingMethod: "avco", cost: "27000", opening: "80" },
  { sku: "HW-GLD", name: "Felt glides, pack of 16", uom: "pack", costingMethod: "avco", cost: "18000", opening: "60" },
  { sku: "FN-OIL", name: "Teak oil, 5 litres", uom: "can", costingMethod: "avco", cost: "410000", opening: "9" },
  { sku: "FN-WAX", name: "Furniture wax, 1 kg", uom: "tin", costingMethod: "avco", cost: "135000", opening: "14" },
  { sku: "FN-SND", name: "Sandpaper, roll", uom: "roll", costingMethod: "avco", cost: "92000", opening: "0" },
  { sku: "PK-WRP", name: "Protective wrap, 50 m", uom: "roll", costingMethod: "avco", cost: "165000", opening: "7" },
];

/** Costs that a furniture maker has and the starter accounts do not name. */
const EXTRA_ACCOUNTS = [
  ["6100", "Workshop and showroom rent"],
  ["6200", "Salaries and wages"],
  ["6300", "Delivery and freight"],
  ["6400", "Electricity and water"],
] as const;

/** Unpaid when the history starts: [direction, contact, what the document says, whole rupiah, days before the start it was issued]. */
const OPENING_INVOICES = [
  ["customer_invoice", "Kopi Senja", "Invoice KR/0412 from the old books", "18500000", 12],
  ["customer_invoice", "Toko Perabot Sentosa", "Invoice KR/0415 from the old books", "42750000", 6],
  ["vendor_bill", "CV Jati Makmur", "Bill JM-2291 from the old books", "27300000", 9],
] as const;

/** The ids of those documents, for the chapter that books their payment. */
export const OPENING_DOCUMENTS = OPENING_INVOICES.map(([, , description]) => ({ id: demoId(`opening-invoice/${slugOf(description)}`) }));

const OPENING_BANK = "385000000";

export function baseSteps(today: string): readonly Step[] {
  const start = daysBefore(today, HISTORY_DAYS);
  const steps: Step[] = [
    {
      date: start,
      as: "sari",
      action: "company.setup",
      input: { firstMonth: `${yearOf(start)}-01`, warehouseCode: DEMO_COMPANY.warehouseCode, warehouseName: DEMO_COMPANY.warehouseName },
    },
  ];
  if (yearOf(today) > yearOf(start)) {
    steps.push({ date: start, as: "budi", action: "accounting.period.open_year", input: { startDate: `${yearOf(today)}-01-01` } });
  }
  steps.push({ date: start, as: "budi", action: "accounting.account.update", input: async (read) => ({ accountId: await accountId(read, "1000"), name: "Bank, operating account" }) });
  steps.push({ date: start, as: "budi", action: "accounting.account.update", input: async (read) => ({ accountId: await accountId(read, "1010"), name: "Showroom cash" }) });
  steps.push({ date: start, as: "budi", action: "accounting.account.update", input: async (read) => ({ accountId: await accountId(read, "4000"), name: "Furniture sales" }) });
  for (const [code, name] of EXTRA_ACCOUNTS) {
    steps.push({ date: start, as: "budi", action: "accounting.account.create", input: { id: demoId(`account/${code}`), code, name, type: "expense" } });
  }
  for (const contact of CUSTOMERS) {
    steps.push({ date: start, as: "dewi", action: "crm.contact.create", input: { id: contactId(slugOf(contact.name)), ...contact } });
  }
  for (const contact of SUPPLIERS) {
    steps.push({ date: start, as: "budi", action: "purchase.contact.create", input: { id: contactId(slugOf(contact.name)), ...contact } });
  }
  for (const { sku, name, uom, costingMethod } of PRODUCTS) {
    steps.push({ date: start, as: "agus", action: "inventory.product.create", input: { id: productId(sku), sku, name, uom, costingMethod } });
  }
  // Only the owner may both move stock and post to the books.
  for (const { sku, cost, opening } of PRODUCTS.filter((product) => product.opening !== "0")) {
    steps.push({
      date: start,
      as: "sari",
      action: "inventory.opening_stock.post",
      input: { id: demoId(`opening-stock/${sku}`), productId: productId(sku), quantity: opening, unitCostMinor: cost, postingDate: start },
    });
  }
  for (const [direction, contact, description, amount, age] of OPENING_INVOICES) {
    const issueDate = daysBefore(start, age);
    steps.push({
      date: start,
      as: "budi",
      action: "accounting.opening_invoice.post",
      input: {
        id: demoId(`opening-invoice/${slugOf(description)}`),
        direction,
        partyId: contactId(slugOf(contact)),
        description,
        issueDate,
        dueDate: daysBefore(issueDate, -30),
        postingDate: start,
        amountMinor: amount,
      },
    });
  }
  steps.push({
    date: start,
    as: "budi",
    action: "accounting.journal.post",
    input: async (read) => ({
      id: demoId("journal/opening-bank"),
      entryDate: start,
      memo: "Bank balance brought in from the old books",
      lines: [
        { accountId: await accountId(read, "1000"), side: "debit", amountMinor: OPENING_BANK },
        { accountId: await accountId(read, "3100"), side: "credit", amountMinor: OPENING_BANK },
      ],
    }),
  });
  return steps;
}
