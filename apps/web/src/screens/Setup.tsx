import { useState } from "react";
import { runAction } from "../api";
import { monthName } from "../dates";
import { Field } from "../ui/Field";
import { FormPage } from "../ui/FormPage";
import { Notice } from "../ui/Notice";
import type { ScreenProps } from "./shared";

const MONTHS = Array.from({ length: 12 }, (_, index) => String(index + 1).padStart(2, "0"));

/** Shown in place of Today until the company can post. */
export function Setup({ can, onSaved }: Pick<ScreenProps, "can" | "onSaved">) {
  const thisYear = new Date().getFullYear();
  const [month, setMonth] = useState("01");
  const [year, setYear] = useState(String(thisYear));
  const [code, setCode] = useState("MAIN");
  const [name, setName] = useState("Main warehouse");

  if (!can("company:configure")) {
    return (
      <>
        <h1 className="oz-title">Today</h1>
        <Notice state="attention" title="This company is not set up yet" detail="Its owner has to finish setup before anyone can record anything." />
      </>
    );
  }
  return (
    <FormPage
      title="Set up your company"
      intro="This opens 12 monthly periods and adds your warehouse, a short list of accounts and the usual deal stages. You can rename the accounts later."
      action="Set up company"
      save={() => runAction("company.setup", { firstMonth: `${year}-${month}`, warehouseCode: code, warehouseName: name })}
      onSaved={() => onSaved("Your company is ready. Next, add your contacts and products.")}
    >
      {(error) => (
        <>
          <Field label="First month of your fiscal year" help="You can record anything dated in the 12 months from here. You cannot open earlier months later." {...error("firstMonth")}>
            {(control) => (
              <select {...control} value={month} onChange={(e) => setMonth(e.target.value)}>
                {MONTHS.map((value) => (
                  <option key={value} value={value}>
                    {monthName(value)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Year">
            {(control) => (
              <select {...control} value={year} onChange={(e) => setYear(e.target.value)}>
                {[thisYear - 1, thisYear, thisYear + 1].map((value) => (
                  <option key={value}>{value}</option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Warehouse name" {...error("warehouseName")}>
            {(control) => <input {...control} required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />}
          </Field>
          <Field label="Warehouse code" help="A short code for lists, up to 20 characters. It cannot be changed later." {...error("warehouseCode")}>
            {(control) => <input {...control} required maxLength={20} pattern="[^\/]+" title="Leave out the slash" value={code} onChange={(e) => setCode(e.target.value)} />}
          </Field>
        </>
      )}
    </FormPage>
  );
}
