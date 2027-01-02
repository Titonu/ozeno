import { useState } from "react";
import { newId, runAction, type DeliveryDto, type ProductDto, type ValuationLayerDto } from "../api";
import { saleName } from "../documents";
import { moneyColumn } from "../money";
import { COSTING } from "../preview";
import { inWords } from "../status";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { FormPage } from "../ui/FormPage";
import { LedgerTable } from "../ui/LedgerTable";
import { ActiveField, activeWord, changedFields, type ScreenProps } from "./shared";
import { DeliveryForm, inStock, placesOf, WriteOffForm } from "./StockForms";
import { StockLevelForm, StockLevels } from "./StockLevels";

const costing = (method: string) => COSTING.get(method) ?? inWords(method);

export function Inventory({ data, can, busy, run, onSaved }: ScreenProps) {
  const [open, setOpen] = useState<ProductDto | "new" | "write-off" | { readonly deliver: DeliveryDto } | { readonly level: string | undefined } | null>(null);
  const { products, valuationLayers: layers } = data.inventory;
  const close = () => setOpen(null);
  if (open === "write-off") {
    return <WriteOffForm data={data} onSaved={onSaved} onClose={close} />;
  }
  if (open !== null && open !== "new" && "level" in open) {
    return <StockLevelForm data={data} productId={open.level} onSaved={onSaved} onClose={close} />;
  }
  if (open !== null && open !== "new" && "deliver" in open) {
    return <DeliveryForm line={open.deliver} data={data} onSaved={onSaved} onClose={close} />;
  }
  if (open !== null) {
    return <ProductForm product={open === "new" ? null : open} onSaved={onSaved} onClose={close} />;
  }
  return (
    <>
      <h1 className="oz-title">Inventory</h1>
      <section>
        <h2 className="oz-section">To deliver</h2>
        <LedgerTable
          label="To deliver"
          rows={data.deliveries}
          rowKey={(line) => JSON.stringify([line.orderId, line.lineNo])}
          empty="Nothing to deliver. Confirmed sales orders with products appear here."
          columns={[
            { head: "Order", cell: (line) => saleName({ number: line.orderNumber }) },
            { head: "Customer", cell: (line) => line.customer },
            { head: "Product", cell: (line) => `${line.sku} ${line.product}` },
            { head: "Ordered", num: true, cell: (line) => line.ordered },
            { head: "To deliver", num: true, cell: (line) => line.remaining },
            { head: "In stock", num: true, cell: (line) => inStock(data, line.productId) },
            ...(can("inventory:write")
              ? [
                  {
                    head: "Action",
                    cell: (line: DeliveryDto) =>
                      placesOf(data, line.productId).length > 0 && (
                        <Button kind="link" aria-label={`Deliver ${line.product}, ${saleName({ number: line.orderNumber })}`} onClick={() => setOpen({ deliver: line })}>
                          Deliver
                        </Button>
                      ),
                  },
                ]
              : []),
          ]}
        />
      </section>
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Products</h2>
          {can("inventory:write") && (
            <Button onClick={() => setOpen("new")}>
              New product
            </Button>
          )}
        </div>
        <LedgerTable
          label="Products"
          rows={[...products].sort((a, b) => a.sku.localeCompare(b.sku))}
          rowKey={(product) => product.id}
          empty="No products yet. Add what you keep in stock."
          columns={[
            { head: "Code", cell: (product) => product.sku },
            { head: "Product", cell: (product) => product.name },
            { head: "Unit", cell: (product) => product.uom },
            { head: "Costing", cell: (product) => costing(product.costingMethod) },
            { head: "Barcode", cell: (product) => product.barcode ?? "None" },
            { head: "Status", cell: (product) => activeWord(product.isActive) },
            ...(can("inventory:write")
              ? [
                  {
                    head: "Action",
                    cell: (product: ProductDto) => (
                      <Button kind="link" aria-label={`Edit ${product.name}`} onClick={() => setOpen(product)}>
                        Edit
                      </Button>
                    ),
                  },
                ]
              : []),
          ]}
        />
      </section>
      <StockLevels rows={data.stockLevels ?? []} can={can} busy={busy} run={run} onSet={(level) => setOpen({ level })} />
      <section>
        <div className="oz-section-head">
          <h2 className="oz-section">Stock by location</h2>
          {can("inventory:write") && data.inventoryAvailability.some((row) => row.available !== "0") && <Button onClick={() => setOpen("write-off")}>Write off stock</Button>}
        </div>
        <LedgerTable
          label="Stock by location"
          rows={data.inventoryAvailability}
          rowKey={(row) => JSON.stringify([row.productId, row.locationId])}
          empty="Nothing to count yet."
          columns={[
            { head: "Code", cell: (row) => row.sku },
            { head: "Product", cell: (row) => row.name },
            { head: "Location", cell: (row) => row.locationName },
            { head: "On hand", num: true, cell: (row) => row.onHand },
            { head: "Reserved", num: true, cell: (row) => row.reserved },
            { head: "Available", num: true, cell: (row) => row.available },
          ]}
        />
      </section>
      {layers !== undefined && <StockValue layers={layers} products={products} />}
    </>
  );
}

function StockValue({ layers, products }: { readonly layers: readonly ValuationLayerDto[]; readonly products: readonly ProductDto[] }) {
  const names = new Map(products.map((product) => [product.id, product.name]));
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
          { head: "Product", cell: (layer) => names.get(layer.productId) ?? layer.productId },
          { head: "Received", cell: (layer) => layer.receivedDate },
          { head: "Quantity left", num: true, cell: (layer) => layer.remainingQty },
          { head: unitCost.head, num: true, cell: (layer) => unitCost.show(layer.unitCost) },
          { head: value.head, num: true, cell: (layer) => (layer.remainingValue === undefined ? "Unknown" : value.show(layer.remainingValue)) },
        ]}
      />
    </section>
  );
}

function ProductForm({ product, onSaved, onClose }: { readonly product: ProductDto | null; readonly onClose: () => void } & Pick<ScreenProps, "onSaved">) {
  const [id] = useState(newId);
  const [sku, setSku] = useState("");
  const [name, setName] = useState(product?.name ?? "");
  const [uom, setUom] = useState("unit");
  const [costingMethod, setCostingMethod] = useState("fifo");
  const [barcode, setBarcode] = useState(product?.barcode ?? "");
  const [isActive, setIsActive] = useState(product?.isActive ?? true);

  const save = async () => {
    if (product === null) {
      await runAction("inventory.product.create", { id, sku, name, uom, costingMethod, ...(barcode.trim() === "" ? {} : { barcode }) });
      return;
    }
    const changes = changedFields({ name: product.name, barcode: product.barcode ?? null, isActive: product.isActive }, { name: name.trim(), barcode: barcode.trim() || null, isActive });
    if (changes !== null) {
      await runAction("inventory.product.update", { productId: product.id, ...changes });
    }
  };

  return (
    <FormPage
      title={product === null ? "New product" : `Edit ${product.name}`}
      action={product === null ? "Add product" : "Save changes"}
      {...(product === null ? { intro: "The code, unit and costing cannot be changed later." } : {})}
      save={save}
      onSaved={() => onSaved(`${name.trim()} ${product === null ? "added" : "saved"}`)}
      onClose={onClose}
    >
      {(error) => (
        <>
          {product === null && (
            <Field label="Code" help="Your own code for it, also called SKU." {...error("sku")}>
              {(control) => <input {...control} required autoFocus maxLength={64} value={sku} onChange={(e) => setSku(e.target.value)} />}
            </Field>
          )}
          <Field label="Name" {...error("name")}>
            {(control) => <input {...control} required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          {product === null && (
            <>
              <Field label="Unit" help="How you count it, such as unit, box or kg." {...error("uom")}>
                {(control) => <input {...control} required maxLength={32} value={uom} onChange={(e) => setUom(e.target.value)} />}
              </Field>
              <Field label="Costing" help="How the cost of what you sell is worked out." {...error("costingMethod")}>
                {(control) => (
                  <select {...control} value={costingMethod} onChange={(e) => setCostingMethod(e.target.value)}>
                    {["fifo", "avco"].map((method) => (
                      <option key={method} value={method}>
                        {costing(method)}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </>
          )}
          <Field label="Barcode (optional)" {...error("barcode")}>
            {(control) => <input {...control} maxLength={64} value={barcode} onChange={(e) => setBarcode(e.target.value)} />}
          </Field>
          {product !== null && <ActiveField help="An inactive product cannot be ordered, received or moved." value={isActive} onChange={setIsActive} {...error("isActive")} />}
        </>
      )}
    </FormPage>
  );
}
