import { useState } from "react";
import { newId, runAction, type DashboardData, type DeliveryDto } from "../api";
import { productOptions } from "../choices";
import { localToday } from "../dates";
import { saleName } from "../documents";
import { Typed } from "../typed";
import { FormPage } from "../ui/FormPage";
import { DateInput, NumberInput, SelectInput, TextInput } from "../ui/inputs";
import type { ScreenProps } from "./shared";

interface FormProps extends Pick<ScreenProps, "onSaved"> {
  readonly data: DashboardData;
  readonly onClose: () => void;
}

/** Where a product can be taken from now. */
export const placesOf = (data: DashboardData, productId: string) => data.inventoryAvailability.filter((row) => row.productId === productId && row.available !== "0");

/** "12", or "12 at Main and 3 at Shop" when it is in more places. */
export function inStock(data: DashboardData, productId: string): string {
  const places = placesOf(data, productId);
  return places.length < 2 ? (places[0]?.available ?? "None") : places.map((row) => `${row.available} at ${row.locationName}`).join(" and ");
}

/** The place chosen, or the first one that has the product. */
function usePlace(data: DashboardData, productId: string) {
  const [chosen, setChosen] = useState("");
  const places = placesOf(data, productId);
  const place = places.find((row) => row.locationId === chosen) ?? places[0];
  const help = place === undefined ? "None in stock." : `${place.available} available at ${place.locationName}.`;
  return { places, place, help, setChosen };
}

function PlaceInput({ places, place, setChosen, error }: Omit<ReturnType<typeof usePlace>, "help"> & { readonly error: { readonly error?: string } }) {
  return places.length < 2 ? null : (
    <SelectInput label="From" choose="Choose a place" options={places.map((row) => ({ value: row.locationId, label: row.locationName }))} value={place?.locationId ?? ""} onChange={setChosen} {...error} />
  );
}

export function DeliveryForm({ line, data, onSaved, onClose }: FormProps & { readonly line: DeliveryDto }) {
  const [id] = useState(newId);
  const [quantity, setQuantity] = useState(line.remaining);
  const [deliveryDate, setDeliveryDate] = useState(localToday);
  const { help, ...from } = usePlace(data, line.productId);

  const save = async () => {
    const typed = new Typed(data.scale);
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

export function WriteOffForm({ data, onSaved, onClose }: FormProps) {
  const [id] = useState(newId);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [writeOffDate, setWriteOffDate] = useState(localToday);
  const { help, ...from } = usePlace(data, productId);
  const product = data.inventory.products.find((candidate) => candidate.id === productId);

  const save = async () => {
    const typed = new Typed(data.scale);
    const lost = typed.quantity("quantity", quantity);
    typed.check();
    await runAction("inventory.stock.write_off", { id, productId, quantity: lost, writeOffDate, reason, ...(from.place === undefined ? {} : { sourceLocationId: from.place.locationId }) });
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
          <SelectInput
            label="Product"
            choose="Choose a product"
            autoFocus
            options={productOptions(data).filter((option) => placesOf(data, option.value).length > 0)}
            value={productId}
            onChange={setProductId}
            {...error("productId")}
          />
          <NumberInput label={product === undefined ? "Quantity" : `Quantity, ${product.uom}`} {...(product === undefined ? {} : { help })} value={quantity} onChange={setQuantity} {...error("quantity")} />
          <PlaceInput {...from} error={error("sourceLocationId")} />
          <TextInput label="Reason" help="Such as Broken in transport." maxLength={200} value={reason} onChange={setReason} {...error("reason")} />
          <DateInput label="Written off on" value={writeOffDate} onChange={setWriteOffDate} {...error("writeOffDate")} />
        </>
      )}
    </FormPage>
  );
}
