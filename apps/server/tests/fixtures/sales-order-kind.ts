import { defineKind, type RecordKind } from "@ozeno/kernel/db";

/**
 * A sales order declared as a `RecordKind`, to test the shape on a document before companies have rows
 * (specs/declared-records.spec.md §2, I-DREC-17). It compiles and nothing uses it: the order's own inputs
 * stay in `src/orders.ts`. Only what the shape can say is declared. The rest is in `COULD_NOT_SAY`.
 */
export const SALES_ORDER_KIND = defineKind({
  key: "sales_order",
  label: "Sales order",
  plural: "Sales orders",
  entity: "sales_order",
  module: "crm",
  table: "sales_orders",
  // See "actions" below: an order has no update, so it has no pair to name.
  actions: [],
  readable: ["crm:read"],
  id: { input: "orderId", from: "crm.order.list" },
  // See "title": an order is named by its number, which is not an input.
  title: "orderDate",
  fields: [
    {
      key: "partyId",
      column: "party_id",
      label: "Customer",
      describe: "Id of the customer, from contact.list.",
      // See "reference": the nearest type is text.
      type: "text",
      max: 200,
      onCreate: { rule: "required" },
      onUpdate: { rule: "never" },
      agentMaySend: true,
    },
    {
      key: "opportunityId",
      column: "opportunity_id",
      label: "Deal",
      describe: "Id of the deal it comes from, from crm.opportunity.list. The deal must be with the same customer.",
      type: "text",
      max: 200,
      onCreate: { rule: "optional" },
      onUpdate: { rule: "never" },
      agentMaySend: true,
    },
    {
      key: "orderDate",
      column: "order_date",
      label: "Order date",
      describe: "Date of the order, as YYYY-MM-DD.",
      type: "date",
      onCreate: { rule: "required" },
      onUpdate: { rule: "never" },
      agentMaySend: true,
    },
    {
      key: "validUntil",
      column: "valid_until",
      label: "Valid until",
      describe: "Last day the offer stands, as YYYY-MM-DD.",
      type: "date",
      onCreate: { rule: "optional" },
      onUpdate: { rule: "never" },
      agentMaySend: true,
    },
  ],
  // See "system": these are set, but by the server and not by an input.
  unset: ["number", "currency", "scale", "status", "invoice_id"],
} as const satisfies RecordKind);

export interface Gap {
  /** A short name, used in the comments above. */
  readonly part: string;
  /** What a sales order needs. */
  readonly needs: string;
  /** What `RecordKind` has today, and what was done here in its place. */
  readonly today: string;
}

/** What `RecordKind` could not say about a sales order. The founder sees this list before PR B starts. */
export const COULD_NOT_SAY: readonly Gap[] = [
  {
    part: "reference",
    needs: "A field that points to another record: the customer, the deal, the product of a line. It names the kind it points to, so a form can offer a search and a preview can show a name.",
    today: "No such type. The customer and the deal are declared as text of 200 characters, which loses the kind they point to and where an agent gets the id.",
  },
  {
    part: "lines",
    needs: "A list of lines inside the record: 1 to 200, in order, each with its own fields, stored in a second table under the key (order, line number) with no id of its own.",
    today: "A kind has one table and one flat list of fields. The lines are left out altogether, and with them the table sales_order_lines.",
  },
  {
    part: "money",
    needs: "A price as an amount of money: sent as whole smallest units (unitPriceMinor), stored in another column and unit (unit_price), and shown in the order's currency and scale.",
    today: "No money type, and a field's input and its column hold the same value. The number type is plain decimal text with no currency.",
  },
  {
    part: "quantity",
    needs: "A quantity: decimal text above zero, in the product's unit.",
    today: "The number type has no lower or upper limit and no unit, so it would accept zero and negative amounts.",
  },
  {
    part: "percentage",
    needs: "A discount and a tax rate in hundredths of a percent: a whole JSON number from 0 to 10000, where the discount is 0 when left out.",
    today: "The number type is decimal text, not a whole number with limits. A field has a value a form starts with, and no value the server fills in when the input leaves it out.",
  },
  {
    part: "state",
    needs: "Fields that can change while the order is a draft and are fixed once it is confirmed, and the states themselves: draft, confirmed, invoiced, cancelled.",
    today: "A field is updated always or never. Every field here is declared as never updated, which is true today only because an order has no update action at all.",
  },
  {
    part: "actions",
    needs: "Actions that are neither create nor update: confirm and cancel. And a kind with a create action and no update.",
    today: "Actions come in pairs of create and update. The order is declared with no actions, so its create action and who may run it are not said.",
  },
  {
    part: "system",
    needs: "Columns the server sets by itself: the number from a counter, the currency and scale from the company, the status, the invoice, and on a line the revenue account from the settings and the delivered quantity from another action.",
    today: "A column is either a field an input sets or listed in unset. These are listed in unset, which reads as if nothing set them.",
  },
  {
    part: "title",
    needs: "A name made of words and a column: \"SO 12\" from the number, which no input sets.",
    today: "The title is the key of one declared field. The order date stands in, which is not what a person calls an order.",
  },
  {
    part: "rules",
    needs: "A rule across fields and records: the deal must be with the same customer, and the customer must be in use.",
    today: "A field has its own length and choices only. These rules stay in the command, as the spec intends, but nothing in the declaration tells a form to expect them.",
  },
];
