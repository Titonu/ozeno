import { createProposalEngine, defineAction } from "@ozeno/kernel/db";
import { advanceOpportunity, billAndPostOrder, invoiceAndPostOrder, receivePurchaseLine } from "./commands.js";
import { TABLE_RULES } from "./tables.js";

/**
 * The only commands an agent may propose (specs/proposals.spec.md §2). `purchase.settings.save` is left
 * out on purpose: an agent must not propose looser bill limits.
 */
export const proposalEngine = createProposalEngine({
  actions: [
    defineAction(advanceOpportunity, { title: "Move an opportunity to another stage", module: "crm" }),
    defineAction(invoiceAndPostOrder, { title: "Invoice a sales order and post it", module: "crm" }),
    defineAction(receivePurchaseLine, { title: "Receive a purchase order line", module: "purchase" }),
    defineAction(billAndPostOrder, { title: "Bill a purchase order and post it", module: "purchase" }),
  ],
  tables: TABLE_RULES,
});
