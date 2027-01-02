import { useState } from "react";
import {
  fetchCostLayers,
  fetchDeliveries,
  fetchProducts,
  fetchStock,
  fetchStockLevels,
  newId,
  runAction,
  type CostLayerDto,
  type DeliveryRowDto,
  type ProductDto,
  type StockLevelDto,
  type StockRowDto,
} from "../api";
import { localToday } from "../dates";
import { saleName } from "../documents";
import type { ListState } from "../loading";
import { amountUnder } from "../money";
import { COSTING } from "../preview";
import { inWords } from "../status";
import { useList, useLoaded } from "../useLoading";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { FormPage } from "../ui/FormPage";
import { LedgerTable } from "../ui/LedgerTable";
import { isNarrowed, ListRows, SearchField, searchQuery } from "../ui/Sections";
import { ActiveField, activeWord, changedFields, type ActionProps, type MovedProps } from "./shared";
import { DeliveryForm, inStock, WriteOffForm } from "./StockForms";
import { StockLevelForm, StockLevels } from "./StockLevels";

const costing = (method: string) => COSTING.get(method) ?? inWords(method);

type Page = ProductDto | "new" | "write-off" | { readonly deliver: DeliveryRowDto } | { readonly level: StockLevelDto | undefined };

/** What was typed in the search field of each section. */
interface Searches {
  readonly deliveries: string;
  readonly products: string;
  readonly levels: string;
  readonly stock: string;
  readonly value: string;
}

const NO_SEARCHES: Searches = { deliveries: "", products: "", levels: "", stock: "", value: "" };

type InventoryProps = MovedProps & ActionProps;

export function Inventory({ workspace, version, can, busy, run, onSaved }: InventoryProps) {
  const [open, setOpen] = useState<Page | null>(null);
  const [searches, setSearches] = useState(NO_SEARCHES);
  const close = () => setOpen(null);
  if (open === "write-off") {
    return <WriteOffForm scale={workspace.scale} onSaved={onSaved} onClose={close} />;
  }
  if (open !== null && open !== "new" && "level" in open) {
    return <StockLevelForm scale={workspace.scale} opened={open.level} onSaved={onSaved} onClose={close} />;
  }
  if (open !== null && open !== "new" && "deliver" in open) {
    return <DeliveryForm line={open.deliver} scale={workspace.scale} onSaved={onSaved} onClose={close} />;
  }
  if (open !== null) {
    return <ProductForm product={open === "new" ? null : open} onSaved={onSaved} onClose={close} />;
  }
  return (
    <Sections
      workspace={workspace}
      version={version}
      can={can}
      busy={busy}
      run={run}
      searches={searches}
      onSearch={(section, text) => setSearches((before) => ({ ...before, [section]: text }))}
      onOpen={setOpen}
    />
  );
}

interface SectionsProps extends Pick<MovedProps, "workspace" | "version" | "can">, ActionProps {
  readonly searches: Searches;
  readonly onSearch: (section: keyof Searches, text: string) => void;
  readonly onOpen: (page: Page) => void;
}

/** The list page. The sections are read here, so only while they are on screen. */
function Sections({ workspace, version, can, busy, run, searches, onSearch, onOpen }: SectionsProps) {
  const deliveries = useList(fetchDeliveries, searchQuery(searches.deliveries), version);
  const products = useList(fetchProducts, searchQuery(searches.products), version);
  const levelsTyped = searches.levels.trim();
  const levels = useLoaded(() => fetchStockLevels(searchQuery(levelsTyped), localToday()), [levelsTyped], version);
  const stock = useList(fetchStock, searchQuery(searches.stock), version);
  const mayWrite = can("inventory:write");
  return (
    <>
      <h1 className="oz-title">Inventory</h1>
      <ToDeliverView
        state={deliveries.state}
        search={searches.deliveries}
        mayDeliver={mayWrite}
        onSearch={(text) => onSearch("deliveries", text)}
        onDeliver={(line) => onOpen({ deliver: line })}
        onMore={deliveries.more}
        onRetry={deliveries.retry}
      />
      <ProductsView
        state={products.state}
        search={searches.products}
        mayWrite={mayWrite}
        onSearch={(text) => onSearch("products", text)}
        onNew={() => onOpen("new")}
        onEdit={onOpen}
        onMore={products.more}
        onRetry={products.retry}
      />
      <StockLevels
        levels={levels.state}
        search={searches.levels}
        onSearch={(text) => onSearch("levels", text)}
        onRetry={levels.reload}
        can={can}
        busy={busy}
        run={run}
        onSet={(level) => onOpen({ level })}
      />
      <StockView
        state={stock.state}
        search={searches.stock}
        mayWrite={mayWrite}
        onSearch={(text) => onSearch("stock", text)}
        onWriteOff={() => onOpen("write-off")}
        onMore={stock.more}
        onRetry={stock.retry}
      />
      {/* Costs are for those who may read both stock and the books. Nobody else asks for them. */}
      {can("inventory:read") && can("accounting:read") && <StockValue currency={workspace.currency} version={version} search={searches.value} onSearch={(text) => onSearch("value", text)} />}
    </>
  );
}

interface SearchedProps<Row, Query> {
  readonly state: ListState<Row, Query>;
  readonly search: string;
  readonly onSearch: (text: string) => void;
  readonly onMore: () => void;
  readonly onRetry: () => void;
}

type Searched = { readonly search?: string };

export function ToDeliverView({ state, search, mayDeliver, onSearch, onDeliver, onMore, onRetry }: SearchedProps<DeliveryRowDto, Searched> & { readonly mayDeliver: boolean; readonly onDeliver: (line: DeliveryRowDto) => void }) {
  return (
    <section>
      <h2 className="oz-section">To deliver</h2>
      <div className="oz-form">
        <SearchField label="Search what to deliver" value={search} onChange={onSearch} />
      </div>
      <ListRows state={state} failedTitle="What to deliver could not be loaded" moreTitle="More lines to deliver could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="To deliver"
          rows={state.rows}
          rowKey={(line) => JSON.stringify([line.orderId, line.lineNo])}
          empty={isNarrowed(state.query) ? "Nothing to deliver matches." : "Nothing to deliver. Confirmed sales orders with products appear here."}
          columns={[
            { head: "Order", cell: (line) => saleName({ number: line.orderNumber }) },
            { head: "Customer", cell: (line) => line.customer },
            { head: "Product", cell: (line) => `${line.sku} ${line.product}` },
            { head: "Ordered", num: true, cell: (line) => line.ordered },
            { head: "To deliver", num: true, cell: (line) => line.remaining },
            { head: "In stock", num: true, cell: (line) => inStock(line.places) },
            ...(mayDeliver
              ? [
                  {
                    head: "Action",
                    cell: (line: DeliveryRowDto) =>
                      line.places.length > 0 && (
                        <Button kind="link" aria-label={`Deliver ${line.product}, ${saleName({ number: line.orderNumber })}`} onClick={() => onDeliver(line)}>
                          Deliver
                        </Button>
                      ),
                  },
                ]
              : []),
          ]}
        />
      </ListRows>
    </section>
  );
}

export function ProductsView({ state, search, mayWrite, onSearch, onNew, onEdit, onMore, onRetry }: SearchedProps<ProductDto, Searched> & { readonly mayWrite: boolean; readonly onNew: () => void; readonly onEdit: (product: ProductDto) => void }) {
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Products</h2>
        {mayWrite && <Button onClick={onNew}>New product</Button>}
      </div>
      <div className="oz-form">
        <SearchField label="Search products" value={search} onChange={onSearch} />
      </div>
      <ListRows state={state} failedTitle="The products could not be loaded" moreTitle="More products could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Products"
          rows={state.rows}
          rowKey={(product) => product.id}
          empty={isNarrowed(state.query) ? "No products match." : "No products yet. Add what you keep in stock."}
          columns={[
            { head: "Code", cell: (product) => product.sku },
            { head: "Product", cell: (product) => product.name },
            { head: "Unit", cell: (product) => product.uom },
            { head: "Costing", cell: (product) => costing(product.costingMethod) },
            { head: "Barcode", cell: (product) => product.barcode ?? "None" },
            { head: "Status", cell: (product) => activeWord(product.isActive) },
            ...(mayWrite
              ? [
                  {
                    head: "Action",
                    cell: (product: ProductDto) => (
                      <Button kind="link" aria-label={`Edit ${product.name}`} onClick={() => onEdit(product)}>
                        Edit
                      </Button>
                    ),
                  },
                ]
              : []),
          ]}
        />
      </ListRows>
    </section>
  );
}

export function StockView({ state, search, mayWrite, onSearch, onWriteOff, onMore, onRetry }: SearchedProps<StockRowDto, Searched> & { readonly mayWrite: boolean; readonly onWriteOff: () => void }) {
  return (
    <section>
      <div className="oz-section-head">
        <h2 className="oz-section">Stock by location</h2>
        {mayWrite && <Button onClick={onWriteOff}>Write off stock</Button>}
      </div>
      <div className="oz-form">
        <SearchField label="Search stock by location" value={search} onChange={onSearch} />
      </div>
      <ListRows state={state} failedTitle="The stock by location could not be loaded" moreTitle="More stock by location could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Stock by location"
          rows={state.rows}
          rowKey={(row) => JSON.stringify([row.productId, row.locationId])}
          empty={isNarrowed(state.query) ? "No stock matches." : "Nothing to count yet."}
          columns={[
            { head: "Code", cell: (row) => row.sku },
            { head: "Product", cell: (row) => row.product },
            { head: "Location", cell: (row) => row.location },
            { head: "On hand", num: true, cell: (row) => row.onHand },
            { head: "Reserved", num: true, cell: (row) => row.reserved },
            { head: "Available", num: true, cell: (row) => row.available },
          ]}
        />
      </ListRows>
    </section>
  );
}

function StockValue({ currency, version, search, onSearch }: { readonly currency: string; readonly version: number; readonly search: string; readonly onSearch: (text: string) => void }) {
  const layers = useList(fetchCostLayers, searchQuery(search), version);
  return <StockValueView state={layers.state} currency={currency} search={search} onSearch={onSearch} onMore={layers.more} onRetry={layers.retry} />;
}

export function StockValueView({ state, currency, search, onSearch, onMore, onRetry }: SearchedProps<CostLayerDto, Searched> & { readonly currency: string }) {
  return (
    <section>
      <h2 className="oz-section">Stock value by receipt</h2>
      <div className="oz-form">
        <SearchField label="Search stock value" value={search} onChange={onSearch} />
      </div>
      <ListRows state={state} failedTitle="The stock value could not be loaded" moreTitle="More receipts could not be loaded" onMore={onMore} onRetry={onRetry}>
        <LedgerTable
          label="Stock value by receipt"
          rows={state.rows}
          rowKey={(layer) => layer.id}
          empty={isNarrowed(state.query) ? "No receipts match." : "No stock has been received yet."}
          columns={[
            { head: "Product", cell: (layer) => layer.product },
            { head: "Received", cell: (layer) => layer.receivedDate },
            { head: "Quantity left", num: true, cell: (layer) => layer.remainingQty },
            { head: `Unit cost, ${currency}`, num: true, cell: (layer) => amountUnder(currency, layer.unitCost) },
            { head: `Value left, ${currency}`, num: true, cell: (layer) => (layer.remainingValue === undefined ? "Unknown" : amountUnder(currency, layer.remainingValue)) },
          ]}
        />
      </ListRows>
    </section>
  );
}

function ProductForm({ product, onSaved, onClose }: { readonly product: ProductDto | null; readonly onClose: () => void } & Pick<MovedProps, "onSaved">) {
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
