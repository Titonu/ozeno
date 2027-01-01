import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { withDefaults } from "../src/api";
import { Inventory } from "../src/screens/Inventory";
import { Purchasing } from "../src/screens/Purchasing";
import { Sales } from "../src/screens/Sales";
import { Today } from "../src/screens/Today";

const money = { minorUnits: "1000", currency: "USD", scale: 2 };
/** What the server sends a role without `accounting:read`: no ledger, stock value or purchase prices. */
const limited = withDefaults({
  tenantId: "t",
  companyId: "c",
  currency: "USD",
  scale: 2,
  mcpToolCount: 0,
  inventory: {},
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
const props = { data: limited, busy: false, run: () => undefined };

describe("screens for a role that may not read accounting", () => {
  it.each([
    ["Today", Today],
    ["Sales", Sales],
    ["Inventory", Inventory],
    ["Purchasing", Purchasing],
  ])("%s renders, with no claim about the ledger and no stock value", (_name, Screen) => {
    const html = renderToStaticMarkup(<Screen {...props} can={(permission) => permission !== "accounting:read"} />);
    expect(html).toContain("<h1");
    expect(html).not.toMatch(/balance|Every receipt has its bill|Stock value|oz-state--posted|Post bill/i);
  });
});
