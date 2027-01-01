import type { ValuationLayerDto } from "../api";
import { moneyColumn } from "../money";
import { inWords } from "../status";
import { LedgerTable } from "../ui/LedgerTable";
import type { ScreenProps } from "./shared";

const COSTING: ReadonlyMap<string, string> = new Map([
  ["fifo", "First in, first out"],
  ["avco", "Average cost"],
  ["standard", "Standard cost"],
]);

export function Inventory({ data }: ScreenProps) {
  const layers = data.inventory.valuationLayers;
  return (
    <>
      <h1 className="oz-title">Inventory</h1>
      <section>
        <h2 className="oz-section">Stock by location</h2>
        <LedgerTable
          label="Stock by location"
          rows={data.inventoryAvailability}
          rowKey={(row) => JSON.stringify([row.productId, row.locationId])}
          empty="No products yet."
          columns={[
            { head: "Code", cell: (row) => row.sku },
            { head: "Product", cell: (row) => row.name },
            { head: "Location", cell: (row) => row.locationCode },
            { head: "Costing", cell: (row) => COSTING.get(row.costingMethod) ?? inWords(row.costingMethod) },
            { head: "On hand", num: true, cell: (row) => row.onHand },
            { head: "Reserved", num: true, cell: (row) => row.reserved },
            { head: "Available", num: true, cell: (row) => row.available },
          ]}
        />
      </section>
      {layers !== undefined && <StockValue layers={layers} />}
    </>
  );
}

function StockValue({ layers }: { readonly layers: readonly ValuationLayerDto[] }) {
  const unitCost = moneyColumn("Unit cost", layers.map((layer) => layer.unitCost));
  const value = moneyColumn("Value left", layers.map((layer) => layer.remainingValue));
  return (
    <section>
      <h2 className="oz-section">Stock value by receipt</h2>
      <LedgerTable
        label="Stock value by receipt"
        rows={layers}
        rowKey={(layer) => layer.id}
        empty="No stock has been received yet."
        columns={[
          { head: "Receipt", cell: (layer) => layer.id },
          { head: "Product", cell: (layer) => layer.productId },
          { head: "Received", cell: (layer) => layer.receivedDate },
          { head: "Quantity left", num: true, cell: (layer) => layer.remainingQty },
          { head: unitCost.head, num: true, cell: (layer) => unitCost.show(layer.unitCost) },
          { head: value.head, num: true, cell: (layer) => (layer.remainingValue === undefined ? "Unknown" : value.show(layer.remainingValue)) },
        ]}
      />
    </section>
  );
}
