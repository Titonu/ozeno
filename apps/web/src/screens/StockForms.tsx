import { useState } from "react";
import { fetchStock, newId, runAction, type DeliveryRowDto, type StockPlaceDto, type WorkspaceDto } from "../api";
import { localToday } from "../dates";
import { saleName } from "../documents";
import { readEveryPage } from "../loading";
import { Typed } from "../typed";
import { useLoaded } from "../useLoading";
import { FormPage } from "../ui/FormPage";
import { DateInput, NumberInput, SelectInput, TextInput } from "../ui/inputs";
import { SearchInput } from "../ui/SearchInput";
import { Failed } from "../ui/Sections";
import { useProductSearch, type ProductOption } from "./OpeningForms";
import type { MovedProps } from "./shared";

interface FormProps extends Pick<MovedProps, "onSaved"> {
  readonly onClose: () => void;
}

/** "12", or "12 at Main and 3 at Shop" when it is in more places. */
export function inStock(places: readonly StockPlaceDto[]): string {
  return places.length < 2 ? (places[0]?.available ?? "None") : places.map((place) => `${place.available} at ${place.location}`).join(" and ");
}

/** Where something can be taken from now. */
export const withStock = (places: readonly StockPlaceDto[]): readonly StockPlaceDto[] => places.filter((place) => place.available !== "0");

/** The place chosen, or the first one that has the product. */
function usePlace(places: readonly StockPlaceDto[]) {
  const [chosen, setChosen] = useState("");
  const place = places.find((candidate) => candidate.locationId === chosen) ?? places[0];
  const help = place === undefined ? "None in stock." : `${place.available} available at ${place.location}.`;
  return { places, place, help, setChosen };
}

function PlaceInput({ places, place, setChosen, error }: Omit<ReturnType<typeof usePlace>, "help"> & { readonly error: { readonly error?: string } }) {
  return places.length < 2 ? null : (
    <SelectInput label="From" choose="Choose a place" options={places.map((row) => ({ value: row.locationId, label: row.location }))} value={place?.locationId ?? ""} onChange={setChosen} {...error} />
  );
}

export function DeliveryForm({ line, scale, onSaved, onClose }: FormProps & Pick<WorkspaceDto, "scale"> & { readonly line: DeliveryRowDto }) {
  const [id] = useState(newId);
  const [quantity, setQuantity] = useState(line.remaining);
  const [deliveryDate, setDeliveryDate] = useState(localToday);
  const { help, ...from } = usePlace(line.places);

  const save = async () => {
    const typed = new Typed(scale);
    const sent = typed.quantity("quantity", quantity);
    typed.check();
    await runAction("crm.order.deliver_line", { id, orderId: line.orderId, lineNo: line.lineNo, quantity: sent, deliveryDate, ...(from.place === undefined ? {} : { sourceLocationId: from.place.locationId }) });
  };
  return (
    <FormPage
      title={`Deliver ${line.product}`}
      intro={`${saleName({ number: line.orderNumber })} for ${line.customer}. Ordered ${line.ordered}, delivered ${line.delivered}. Record it when the goods leave: a delivery cannot be taken back in Ozeno yet.`}
      action="Post delivery"
      save={save}
      onSaved={() => onSaved(`${quantity.trim()} ${line.product} delivered to ${line.customer}`, true)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <NumberInput label={`Quantity, ${line.uom}`} help={help} autoFocus value={quantity} onChange={setQuantity} {...error("quantity")} />
          <PlaceInput {...from} error={error("sourceLocationId")} />
          <DateInput label="Delivered on" value={deliveryDate} onChange={setDeliveryDate} {...error("deliveryDate")} />
        </>
      )}
    </FormPage>
  );
}

export function WriteOffForm({ scale, onSaved, onClose }: FormProps & Pick<WorkspaceDto, "scale">) {
  const [id] = useState(newId);
  const [product, setProduct] = useState<ProductOption | null>(null);
  const { search, found } = useProductSearch({ inStock: true });
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [writeOffDate, setWriteOffDate] = useState(localToday);
  const productId = product?.value;
  const stock = useLoaded(() => (productId === undefined ? Promise.resolve([]) : readEveryPage((page) => fetchStock({ productId }, page))), [productId]);
  const { help, ...from } = usePlace(stock.state.status === "ready" ? withStock(stock.state.value) : []);

  const save = async () => {
    const typed = new Typed(scale);
    const lost = typed.quantity("quantity", quantity);
    // Without the places the server would choose one the person never saw.
    if (productId !== undefined && stock.state.status !== "ready") {
      typed.wrong("productId", "Where this product is has not been read yet. Try again.");
    }
    typed.check();
    await runAction("inventory.stock.write_off", { id, productId: productId ?? "", quantity: lost, writeOffDate, reason, ...(from.place === undefined ? {} : { sourceLocationId: from.place.locationId }) });
  };
  return (
    <FormPage
      title="Write off stock"
      intro="For goods that were lost, broken or used up. Their cost is booked as a stock loss, and a write-off cannot be taken back in Ozeno yet."
      action="Post write-off"
      save={save}
      onSaved={() => onSaved(`${quantity.trim()} ${product?.name ?? ""} written off`, true)}
      onClose={onClose}
    >
      {(error) => (
        <>
          <SearchInput label="Product" autoFocus value={product} onChange={(next) => setProduct(next === null ? null : (found.get(next.value) ?? null))} search={search} {...error("productId")} />
          <NumberInput label={product === null ? "Quantity" : `Quantity, ${product.uom}`} {...(product !== null && stock.state.status === "ready" ? { help } : {})} value={quantity} onChange={setQuantity} {...error("quantity")} />
          {stock.state.status === "failed" && <Failed title="Where this product is could not be loaded" error={stock.state.error} onRetry={stock.reload} />}
          <PlaceInput {...from} error={error("sourceLocationId")} />
          <TextInput label="Reason" help="Such as Broken in transport." maxLength={200} value={reason} onChange={setReason} {...error("reason")} />
          <DateInput label="Written off on" value={writeOffDate} onChange={setWriteOffDate} {...error("writeOffDate")} />
        </>
      )}
    </FormPage>
  );
}
