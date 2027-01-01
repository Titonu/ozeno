import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { withDefaults } from "../src/api";
import type { ReactElement } from "react";
import { Contacts } from "../src/screens/Contacts";
import { Inventory } from "../src/screens/Inventory";
import { Purchasing } from "../src/screens/Purchasing";
import { Sales } from "../src/screens/Sales";
import { Settings } from "../src/screens/Settings";
import { Setup } from "../src/screens/Setup";
import { changedFields } from "../src/screens/shared";
import { Today } from "../src/screens/Today";

const money = { minorUnits: "1000", currency: "USD", scale: 2 };
/** What the server sends a role without `accounting:read`: no ledger, stock value or purchase prices. */
const limited = withDefaults({
  tenantId: "t",
  companyId: "c",
  currency: "USD",
  scale: 2,
  mcpToolCount: 0,
  inventory: { products: [{ id: "p", sku: "S-1", name: "Sensor", uom: "unit", costingMethod: "fifo", isActive: true }], locations: [] },
  parties: [{ id: "v", kind: "organization", name: "Apex Supply", isActive: true }],
  opportunities: [{ id: "o", partyId: "p", title: "Deal", stageId: "proposal", expectedRevenue: money, probabilityBps: 5000, probabilitySource: "manual" }],
  inventoryAvailability: [
    { productId: "p", sku: "S-1", name: "Sensor", costingMethod: "fifo", locationId: "l", locationCode: "WH", locationName: "Main", onHand: "5", reserved: "0", available: "5" },
  ],
  purchaseOrders: [
    {
      id: "po-1",
      vendorPartyId: "v",
      currency: "USD",
      scale: 2,
      orderDate: "2026-01-01",
      status: "received",
      lines: [{ lineId: "line-1", productId: "p", description: "Sensor", orderedQty: "5", receivedQty: "5", billedQty: "0", taxRateBps: 0 }],
    },
  ],
});
const props = { data: limited, busy: false, run: () => undefined, onSaved: async () => undefined };

describe("screens for a role that may not read accounting", () => {
  it.each([
    ["Today", Today],
    ["Sales", Sales],
    ["Inventory", Inventory],
    ["Purchasing", Purchasing],
    ["Contacts", Contacts],
  ])("%s renders, with no claim about the ledger and no stock value", (_name, Screen) => {
    const html = renderToStaticMarkup(<Screen {...props} can={(permission) => permission !== "accounting:read"} />);
    expect(html).toContain("<h1");
    expect(html).not.toMatch(/balance|Every receipt has its bill|Stock value|oz-state--posted|Post bill/i);
  });
});

const only = (...permissions: string[]) => (permission: string) => permissions.includes(permission);
const html = (element: ReactElement) => renderToStaticMarkup(element);

describe("setup", () => {
  it("is a form for the owner, and a pointer to the owner for everyone else", () => {
    expect(html(<Setup can={only("company:configure")} onSaved={props.onSaved} />)).toMatch(/<form.*Set up company/s);
    const other = html(<Setup can={only("accounting:write")} onSaved={props.onSaved} />);
    expect(other).toContain("Its owner has to finish setup");
    expect(other).not.toContain("<form");
  });
});

describe("lists of records", () => {
  it("show names, never ids, and the buttons only to those who may change them", () => {
    const buying = html(<Purchasing {...props} can={only()} />);
    expect(buying).toContain("Apex Supply");
    expect(buying).not.toMatch(/line-1|>v</);
    for (const [Screen, button, permission] of [
      [Contacts, "New contact", "purchase:write"],
      [Inventory, "New product", "inventory:write"],
      [Settings, "New account", "accounting:write"],
      [Settings, "Open next year", "accounting:close_period"],
    ] as const) {
      const data = { ...limited, fiscalPeriods: [{ id: "a", startDate: "2027-01-01", endDate: "2027-01-31", status: "open" }] };
      expect(html(<Screen {...props} data={data} can={only(permission)} />)).toContain(button);
      expect(html(<Screen {...props} data={data} can={only()} />)).not.toContain(button);
    }
  });

  it("offer to close only the oldest open period", () => {
    const periods = [
      { id: "a", startDate: "2027-01-01", endDate: "2027-01-31", status: "closed" },
      { id: "b", startDate: "2027-02-01", endDate: "2027-02-28", status: "open" },
      { id: "c", startDate: "2027-03-01", endDate: "2027-03-31", status: "open" },
    ];
    const shown = html(<Settings {...props} data={{ ...limited, fiscalPeriods: periods }} can={only("accounting:close_period")} />);
    expect(shown.match(/aria-label="Close [^"]+"/g)).toEqual(['aria-label="Close February 2027"']);
  });

  it("use neither Jade nor Indigo for records people keep", () => {
    for (const Screen of [Contacts, Inventory, Settings]) {
      expect(html(<Screen {...props} can={() => true} />)).not.toMatch(/--posted|--proposed|oz-proposed/);
    }
  });
});

it("a change sends only what the person changed", () => {
  const before = { name: "Acme", email: null as string | null, isActive: true };
  expect(changedFields(before, { ...before })).toBeNull();
  expect(changedFields(before, { ...before, email: "a@b.test" })).toEqual({ email: "a@b.test" });
  expect(changedFields({ ...before, email: "a@b.test" }, before)).toEqual({ email: null });
});
