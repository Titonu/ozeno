import { useState } from "react";
import { newId, runAction, type DashboardData } from "../api";
import { accountsOfType, contactOptions, productOptions } from "../choices";
import { Typed } from "../typed";
import { FormPage } from "../ui/FormPage";
import { DateInput, NumberInput, SelectInput, TextInput } from "../ui/inputs";
import { contactHelp } from "./SalesForms";
import type { ScreenProps } from "./shared";

interface FormProps extends Pick<ScreenProps, "onSaved"> {
  readonly data: DashboardData;
  readonly onClose: () => void;
}

/** Opening balances usually go on the first open day. */
const firstOpenDay = (data: DashboardData) => data.fiscalPeriods.find((period) => period.status === "open")?.startDate ?? "";

export function OpeningInvoiceForm({ data, onSaved, onClose }: FormProps) {
  const [id] = useState(newId);
  const [direction, setDirection] = useState("");
  const [partyId, setPartyId] = useState("");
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
    await runAction("accounting.opening_invoice.post", { id, direction, partyId, description, issueDate, ...(dueDate === "" ? {} : { dueDate }), postingDate, amountMinor });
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
          <SelectInput label={isBill ? "Supplier" : "Customer"} choose="Choose a contact" options={contactOptions(data)} {...contactHelp(data)} value={partyId} onChange={setPartyId} {...error("partyId")} />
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

export function OpeningStockForm({ data, onSaved, onClose }: FormProps) {
  const [id] = useState(newId);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [unitCost, setUnitCost] = useState("");
  const [postingDate, setPostingDate] = useState(() => firstOpenDay(data));
  const product = data.inventory.products.find((candidate) => candidate.id === productId);

  const save = async () => {
    const typed = new Typed(data.scale);
    const input = { id, productId, quantity: typed.quantity("quantity", quantity), unitCostMinor: typed.amount("unitCostMinor", unitCost, true), postingDate };
    typed.check();
    await runAction("inventory.opening_stock.post", input);
  };
  return (
    <FormPage
      title="Bring in opening stock"
      intro="What you had in stock when you started with Ozeno. Goods that arrive later are received on their purchase order."
      action="Post opening stock"
      save={save}
      onSaved={() => onSaved(`${quantity.trim()} ${product?.name ?? ""} brought in`, true)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <SelectInput label="Product" choose="Choose a product" autoFocus options={productOptions(data)} value={productId} onChange={setProductId} {...error("productId")} />
          <NumberInput label={product === undefined ? "Quantity" : `Quantity, ${product.uom}`} value={quantity} onChange={setQuantity} {...error("quantity")} />
          <NumberInput label={`Cost of one, ${data.currency}`} value={unitCost} onChange={setUnitCost} {...error("unitCostMinor")} />
          <DateInput label="Post on" help="A date in an open period, usually your first day with Ozeno." value={postingDate} onChange={setPostingDate} {...error("postingDate")} />
        </>
      )}
    </FormPage>
  );
}

export function DefaultAccountsForm({ data, onSaved, onClose }: FormProps) {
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
