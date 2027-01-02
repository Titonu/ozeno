import { useState } from "react";
import { fetchContacts, fetchProducts, newId, runAction, type DashboardData } from "../api";
import { accountsOfType, type Option } from "../choices";
import { Typed } from "../typed";
import { FormPage } from "../ui/FormPage";
import { DateInput, NumberInput, SelectInput, TextInput } from "../ui/inputs";
import { MOST_MATCHES, SearchInput } from "../ui/SearchInput";
import type { ScreenProps } from "./shared";

interface FormProps<Data = DashboardData> extends Pick<ScreenProps, "onSaved"> {
  readonly data: Data;
  readonly onClose: () => void;
}

/** Opening balances usually go on the first open day. */
const firstOpenDay = (data: Pick<DashboardData, "fiscalPeriods">) => data.fiscalPeriods.find((period) => period.status === "open")?.startDate ?? "";

export const searchContacts = async (search: string): Promise<readonly Option[]> =>
  (await fetchContacts({ search, isActive: true }, { limit: MOST_MATCHES })).rows.map((contact) => ({ value: contact.id, label: contact.name }));

export function OpeningInvoiceForm({ data, onSaved, onClose }: FormProps<Pick<DashboardData, "currency" | "scale" | "fiscalPeriods">>) {
  const [id] = useState(newId);
  const [direction, setDirection] = useState("");
  const [party, setParty] = useState<Option | null>(null);
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [issueDate, setIssueDate] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [postingDate, setPostingDate] = useState(() => firstOpenDay(data));
  const isBill = direction === "vendor_bill";

  const save = async () => {
    const typed = new Typed(data.scale);
    const amountMinor = typed.amount("amountMinor", amount, true);
    typed.check();
    await runAction("accounting.opening_invoice.post", { id, direction, partyId: party?.value ?? "", description, issueDate, ...(dueDate === "" ? {} : { dueDate }), postingDate, amountMinor });
  };
  return (
    <FormPage
      title="Bring in an unpaid invoice or bill"
      intro="One that was still open when you started with Ozeno. Enter only what is left to pay, tax included: its sale or expense and its tax were booked before."
      action="Post opening balance"
      save={save}
      onSaved={() => onSaved(`${description.trim()} brought in`, true)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <SelectInput
            label="Who owes it?"
            choose="Choose one"
            autoFocus
            options={[
              { value: "customer_invoice", label: "A customer owes you" },
              { value: "vendor_bill", label: "You owe a supplier" },
            ]}
            value={direction}
            onChange={setDirection}
            {...error("direction")}
          />
          <SearchInput label={isBill ? "Supplier" : "Customer"} value={party} onChange={setParty} search={searchContacts} {...error("partyId")} />
          <TextInput label="Description" help="What you recognise it by, such as its old number." maxLength={500} value={description} onChange={setDescription} {...error("description")} />
          <NumberInput label={`Left to pay, ${data.currency}`} value={amount} onChange={setAmount} {...error("amountMinor")} />
          <DateInput label="Original date" value={issueDate} onChange={setIssueDate} {...error("issueDate")} />
          <DateInput label="Due on" optional value={dueDate} onChange={setDueDate} {...error("dueDate")} />
          <DateInput label="Post on" help="A date in an open period, usually your first day with Ozeno." value={postingDate} onChange={setPostingDate} {...error("postingDate")} />
        </>
      )}
    </FormPage>
  );
}

/** A product to choose, with the unit it is counted in. */
interface ProductOption extends Option {
  readonly uom: string;
}

const searchProducts = async (search: string): Promise<readonly ProductOption[]> =>
  (await fetchProducts({ search, isActive: true }, { limit: MOST_MATCHES })).rows.map((product) => ({ value: product.id, label: `${product.sku} ${product.name}`, uom: product.uom }));

export function OpeningStockForm({ data, onSaved, onClose }: FormProps<Pick<DashboardData, "currency" | "scale" | "fiscalPeriods">>) {
  const [id] = useState(newId);
  const [product, setProduct] = useState<ProductOption | null>(null);
  /** The units of the products found so far: the field hands back a name and an id only. */
  const [units] = useState(() => new Map<string, string>());
  const search = async (text: string) => {
    const found = await searchProducts(text);
    for (const option of found) {
      units.set(option.value, option.uom);
    }
    return found;
  };
  const [quantity, setQuantity] = useState("");
  const [unitCost, setUnitCost] = useState("");
  const [postingDate, setPostingDate] = useState(() => firstOpenDay(data));

  const save = async () => {
    const typed = new Typed(data.scale);
    const input = { id, productId: product?.value ?? "", quantity: typed.quantity("quantity", quantity), unitCostMinor: typed.amount("unitCostMinor", unitCost, true), postingDate };
    typed.check();
    await runAction("inventory.opening_stock.post", input);
  };
  return (
    <FormPage
      title="Bring in opening stock"
      intro="What you had in stock when you started with Ozeno. Goods that arrive later are received on their purchase order."
      action="Post opening stock"
      save={save}
      onSaved={() => onSaved(`${quantity.trim()} ${product?.label ?? ""} brought in`, true)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <SearchInput label="Product" autoFocus value={product} onChange={(next) => setProduct(next === null ? null : { ...next, uom: units.get(next.value) ?? "" })} search={search} {...error("productId")} />
          <NumberInput label={product === null || product.uom === "" ? "Quantity" : `Quantity, ${product.uom}`} value={quantity} onChange={setQuantity} {...error("quantity")} />
          <NumberInput label={`Cost of one, ${data.currency}`} value={unitCost} onChange={setUnitCost} {...error("unitCostMinor")} />
          <DateInput label="Post on" help="A date in an open period, usually your first day with Ozeno." value={postingDate} onChange={setPostingDate} {...error("postingDate")} />
        </>
      )}
    </FormPage>
  );
}

export function DefaultAccountsForm({ data, onSaved, onClose }: FormProps<Pick<DashboardData, "accounts" | "settingAccounts">>) {
  const [salesAccountId, setSales] = useState(data.settingAccounts?.salesAccountId ?? "");
  const [openingBalanceAccountId, setOpening] = useState(data.settingAccounts?.openingBalanceAccountId ?? "");
  return (
    <FormPage
      title="Change default accounts"
      intro="This counts for new orders and opening balances. What is saved or posted already stays as it is."
      action="Save changes"
      save={() => runAction("accounting.default_accounts.save", { salesAccountId, openingBalanceAccountId })}
      onSaved={() => onSaved("Default accounts saved")}
      onClose={onClose}
    >
      {(error) => (
        <>
          <SelectInput label="Sales" help="Where sales orders book what you sell. A revenue account." choose="Choose an account" autoFocus options={accountsOfType(data, "revenue")} value={salesAccountId} onChange={setSales} {...error("salesAccountId")} />
          <SelectInput label="Opening balance" help="The other side of what you bring in. An equity account." choose="Choose an account" options={accountsOfType(data, "equity")} value={openingBalanceAccountId} onChange={setOpening} {...error("openingBalanceAccountId")} />
        </>
      )}
    </FormPage>
  );
}
