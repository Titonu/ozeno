import { useState } from "react";
import { runAction, type DashboardData, type StockLevelDto } from "../api";
import { productOptions } from "../choices";
import { remainingQty } from "../quantity";
import { Typed } from "../typed";
import { Button } from "../ui/Button";
import { FormPage } from "../ui/FormPage";
import { NumberInput, SelectInput } from "../ui/inputs";
import { LedgerTable } from "../ui/LedgerTable";
import { StateMark } from "../ui/StateMark";
import type { ScreenProps } from "./shared";

/** Low first, then late, then the rest, each by product code (specs/reorder-rules.spec.md §7). */
const rank = (row: StockLevelDto): number => (row.state === "low" ? 0 : row.lateSince !== undefined ? 1 : 2);

function Standing({ row }: { readonly row: StockLevelDto }) {
  if (row.state === "low") {
    return <StateMark state="attention">Low</StateMark>;
  }
  if (row.lateSince !== undefined) {
    return <StateMark state="attention">Late since {row.lateSince}</StateMark>;
  }
  return <>{row.state === "waiting" ? "Waiting" : "Enough"}</>;
}

interface StockLevelsProps extends Pick<ScreenProps, "can" | "busy" | "run"> {
  readonly rows: readonly StockLevelDto[];
  /** Opens the form, filled for the product when one is given. */
  readonly onSet: (productId?: string) => void;
}

export function StockLevels({ rows, can, busy, run, onSet }: StockLevelsProps) {
  const mayChange = can("inventory:write");
  return (
    <section className="oz-dense">
      <div className="oz-section-head">
        <h2 className="oz-section">Stock levels</h2>
        {mayChange && <Button onClick={() => onSet()}>Set stock level</Button>}
      </div>
      <LedgerTable
        label="Stock levels"
        rows={[...rows].sort((a, b) => rank(a) - rank(b) || a.sku.localeCompare(b.sku))}
        rowKey={(row) => row.productId}
        empty="No stock levels yet. Set one to be told when a product runs low."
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
                      <Button kind="link" aria-label={`Edit the stock level of ${row.name}`} onClick={() => onSet(row.productId)}>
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
    </section>
  );
}

interface FormProps extends Pick<ScreenProps, "onSaved"> {
  readonly data: DashboardData;
  /** The product the form opens with. */
  readonly productId: string | undefined;
  readonly onClose: () => void;
}

export function StockLevelForm({ data, productId: opened, onSaved, onClose }: FormProps) {
  const ruleOf = (id: string) => data.stockLevels?.find((row) => row.productId === id);
  const filled = (id: string) => ({ productId: id, min: ruleOf(id)?.minQty ?? "", target: ruleOf(id)?.maxQty ?? "", multiple: ruleOf(id)?.multipleQty ?? "" });
  const [form, setForm] = useState(() => filled(opened ?? ""));
  const product = data.inventory.products.find((candidate) => candidate.id === form.productId);
  const unit = product === undefined ? "" : `, ${product.uom}`;

  const save = async () => {
    const typed = new Typed(data.scale);
    const minQty = typed.level("minQty", form.min);
    const targetQty = typed.level("targetQty", form.target);
    const multipleQty = form.multiple.trim() === "" ? undefined : typed.quantity("multipleQty", form.multiple);
    if (minQty !== "" && targetQty !== "" && remainingQty(minQty, targetQty) !== null) {
      typed.wrong("targetQty", "The target cannot be below the minimum");
    }
    typed.check();
    await runAction("inventory.reorder_rule.set", { productId: form.productId, minQty, targetQty, ...(multipleQty === undefined ? {} : { multipleQty }) });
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
          <SelectInput label="Product" choose="Choose a product" autoFocus options={productOptions(data)} value={form.productId} onChange={(id) => setForm(filled(id))} {...error("productId")} />
          <NumberInput label={`Minimum${unit}`} help="Below this the product is low." value={form.min} onChange={(min) => setForm({ ...form, min })} {...error("minQty")} />
          <NumberInput label={`Target${unit}`} help="What to fill up to." value={form.target} onChange={(target) => setForm({ ...form, target })} {...error("targetQty")} />
          <NumberInput label="Order multiple" optional help="The quantity to order is rounded up to it, such as a box of 12." value={form.multiple} onChange={(multiple) => setForm({ ...form, multiple })} {...error("multipleQty")} />
        </>
      )}
    </FormPage>
  );
}
