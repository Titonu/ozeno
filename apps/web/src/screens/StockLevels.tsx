import { useState } from "react";
import { fetchStockLevels, runAction, type StockLevelDto, type StockLevelsDto, type WorkspaceDto } from "../api";
import { localToday } from "../dates";
import type { Loaded } from "../loading";
import { remainingQty } from "../quantity";
import { Typed } from "../typed";
import { useLoaded } from "../useLoading";
import { Button } from "../ui/Button";
import { FormPage } from "../ui/FormPage";
import { NumberInput } from "../ui/inputs";
import { LedgerTable } from "../ui/LedgerTable";
import { SearchInput } from "../ui/SearchInput";
import { Failed, SearchField } from "../ui/Sections";
import { StateMark } from "../ui/StateMark";
import { productOption, useProductSearch, type ProductOption } from "./OpeningForms";
import type { ActionProps, MovedProps } from "./shared";

function Standing({ row }: { readonly row: StockLevelDto }) {
  if (row.state === "low") {
    return <StateMark state="attention">Low</StateMark>;
  }
  if (row.lateSince !== undefined) {
    return <StateMark state="attention">Late since {row.lateSince}</StateMark>;
  }
  return <>{row.state === "waiting" ? "Waiting" : "Enough"}</>;
}

interface StockLevelsProps extends Pick<MovedProps, "can">, ActionProps {
  readonly levels: Loaded<StockLevelsDto>;
  readonly search: string;
  readonly onSearch: (text: string) => void;
  readonly onRetry: () => void;
  /** Opens the form, filled from the row when one is given. */
  readonly onSet: (level?: StockLevelDto) => void;
}

/** Low first, then late, then the rest: the server's order (specs/reorder-rules.spec.md §7). */
export function StockLevels({ levels, search, onSearch, onRetry, can, busy, run, onSet }: StockLevelsProps) {
  const mayChange = can("inventory:write");
  return (
    <section className="oz-dense">
      <div className="oz-section-head">
        <h2 className="oz-section">Stock levels</h2>
        {mayChange && <Button onClick={() => onSet()}>Set stock level</Button>}
      </div>
      <div className="oz-form">
        <SearchField label="Search stock levels" value={search} onChange={onSearch} />
      </div>
      {levels.status === "loading" && <p className="oz-muted">Loading…</p>}
      {levels.status === "failed" && <Failed title="The stock levels could not be loaded" error={levels.error} onRetry={onRetry} />}
      {levels.status === "ready" && levels.value.tooLong && <p className="oz-muted">There are more than 2,000 stock levels, so not all of them are shown. Search to find one.</p>}
      {levels.status === "ready" && (
        <LedgerTable
          label="Stock levels"
          rows={levels.value.rows}
          rowKey={(row) => row.productId}
          empty={search.trim() === "" ? "No stock levels yet. Set one to be told when a product runs low." : "No stock levels match."}
          columns={[
            { head: "Code", cell: (row) => row.sku },
            { head: "Product", cell: (row) => row.name },
            { head: "On hand", num: true, cell: (row) => row.onHandQty },
            { head: "On order", num: true, cell: (row) => row.onOrderQty },
            { head: "To deliver", num: true, cell: (row) => row.toDeliverQty },
            { head: "Expected", num: true, cell: (row) => row.expectedQty },
            { head: "Minimum", num: true, cell: (row) => row.minQty },
            { head: "Target", num: true, cell: (row) => row.maxQty },
            { head: "To order", num: true, cell: (row) => row.orderQty ?? "" },
            { head: "State", cell: (row) => <Standing row={row} /> },
            ...(mayChange
              ? [
                  {
                    head: "Action",
                    cell: (row: StockLevelDto) => (
                      <div className="oz-actions">
                        <Button kind="link" aria-label={`Edit the stock level of ${row.name}`} onClick={() => onSet(row)}>
                          Edit
                        </Button>
                        <Button
                          kind="danger"
                          aria-label={`Remove the stock level of ${row.name}`}
                          disabled={busy}
                          onClick={() => run(`Stock level of ${row.name} removed`, () => runAction("inventory.reorder_rule.remove", { productId: row.productId }))}
                        >
                          Remove
                        </Button>
                      </div>
                    ),
                  },
                ]
              : []),
          ]}
        />
      )}
    </section>
  );
}

interface FormProps extends Pick<MovedProps, "onSaved"> {
  readonly scale: WorkspaceDto["scale"];
  /** The row the form opens with. */
  readonly opened: StockLevelDto | undefined;
  readonly onClose: () => void;
}

interface Fields {
  readonly min: string;
  readonly target: string;
  readonly multiple: string;
}

const fieldsOf = (level: StockLevelDto | undefined): Fields => ({ min: level?.minQty ?? "", target: level?.maxQty ?? "", multiple: level?.multipleQty ?? "" });

/** The level the chosen product has now: none, one, or not known yet. */
export type CurrentLevel = { readonly known: true; readonly level: StockLevelDto | undefined } | { readonly known: false };

/** `read` is the read of the chosen product's own level. Until it answers, only the row the form was opened from stands for it. */
export function currentLevel(productId: string | undefined, opened: StockLevelDto | undefined, read: Loaded<StockLevelsDto>): CurrentLevel {
  if (productId === undefined) {
    return { known: true, level: undefined };
  }
  if (read.status === "ready") {
    return { known: true, level: read.value.rows.find((row) => row.productId === productId) };
  }
  return opened?.productId === productId ? { known: true, level: opened } : { known: false };
}

/** Saving replaces the whole level, so a form that does not know the stored one could drop what it holds. */
export const levelRefusal = (current: CurrentLevel): string | undefined => (current.known ? undefined : "The current level of this product has not been read yet, so it cannot be replaced. Try again.");

export function StockLevelForm({ scale, opened, onSaved, onClose }: FormProps) {
  const products = useProductSearch();
  const [product, setProduct] = useState<ProductOption | null>(() => (opened === undefined ? null : productOption(opened.productId, opened.sku, opened.name, opened.unit)));
  const productId = product?.value;
  const read = useLoaded(() => (productId === undefined ? Promise.resolve({ rows: [], tooLong: false }) : fetchStockLevels({ productId }, localToday())), [productId]);
  const current = currentLevel(productId, opened, read.state);
  /** Only the fields the person typed in. The others show what the product has, also when that arrives later. */
  const [edits, setEdits] = useState<Partial<Fields>>({});
  const form: Fields = { ...fieldsOf(current.known ? current.level : undefined), ...edits };
  const unit = product === null ? "" : `, ${product.uom}`;

  const save = async () => {
    const typed = new Typed(scale);
    const refusal = levelRefusal(current);
    if (refusal !== undefined) {
      typed.wrong("productId", refusal);
    }
    const minQty = typed.level("minQty", form.min);
    const targetQty = typed.level("targetQty", form.target);
    const multipleQty = form.multiple.trim() === "" ? undefined : typed.quantity("multipleQty", form.multiple);
    if (minQty !== "" && targetQty !== "" && remainingQty(minQty, targetQty) !== null) {
      typed.wrong("targetQty", "The target cannot be below the minimum");
    }
    typed.check();
    await runAction("inventory.reorder_rule.set", { productId: productId ?? "", minQty, targetQty, ...(multipleQty === undefined ? {} : { multipleQty }) });
  };
  return (
    <FormPage
      title="Set stock level"
      intro="Ozeno marks the product low when stock, with what is on order and without what is sold, falls below the minimum. It orders nothing."
      action="Save stock level"
      save={save}
      onSaved={() => onSaved(`Stock level of ${product?.name ?? "the product"} saved`)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <SearchInput
            label="Product"
            autoFocus
            value={product}
            onChange={(next) => {
              setProduct(next === null ? null : (products.found.get(next.value) ?? null));
              setEdits({});
            }}
            search={products.search}
            {...error("productId")}
          />
          {!current.known && read.state.status === "loading" && <p className="oz-muted">Loading the current level…</p>}
          {!current.known && read.state.status === "failed" && <Failed title="The current level of this product could not be loaded" error={read.state.error} onRetry={read.reload} />}
          <NumberInput label={`Minimum${unit}`} help="Below this the product is low." value={form.min} onChange={(min) => setEdits({ ...edits, min })} {...error("minQty")} />
          <NumberInput label={`Target${unit}`} help="What to fill up to." value={form.target} onChange={(target) => setEdits({ ...edits, target })} {...error("targetQty")} />
          <NumberInput label="Order multiple" optional help="The quantity to order is rounded up to it, such as a box of 12." value={form.multiple} onChange={(multiple) => setEdits({ ...edits, multiple })} {...error("multipleQty")} />
        </>
      )}
    </FormPage>
  );
}
