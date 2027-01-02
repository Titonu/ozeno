import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Account } from "../src/Account";
import { inTopBar } from "../src/preferences";

const none = () => undefined;
const account = (label: string, company?: string) =>
  renderToStaticMarkup(
    <Account email="rina@contoh.example" label={label} company={company === undefined ? undefined : <select aria-label="Company"><option>{company}</option></select>} density="default" theme="light" layout="side" onDensity={none} onTheme={none} onLayout={none} onSignOut={none} />,
  );

describe("the account panel (record-page.spec.md section 5)", () => {
  it("offers the two layouts, with the stored one chosen", () => {
    const shown = account("rina@contoh.example");
    expect(shown).toMatch(/<legend class="oz-sr">Layout<\/legend>/);
    expect(shown).toMatch(/<input type="radio" name="Layout" checked=""\/>Menu at the side/);
    expect(shown).toMatch(/<input type="radio" name="Layout"\/>Menu at the top/);
  });

  it("says on its button what it is given, and always shows the email inside", () => {
    const shown = account("PT Contoh Dagang", "PT Contoh Dagang, owner");
    expect(shown).toMatch(/oz-account-toggle"[^>]*>PT Contoh Dagang<\/button>/);
    expect(shown).toContain('<span class="oz-muted oz-account-email">rina@contoh.example</span>');
  });

  it("holds the company choice only when it is given one", () => {
    expect(account("PT Contoh Dagang", "PT Contoh Dagang, owner")).toContain('<select aria-label="Company">');
    expect(account("rina@contoh.example")).not.toContain("Company");
  });
});

describe("I-UI-16: below the top bar's width both layouts are the same", () => {
  it("moves the company choice only where the pages are in a row", () => {
    expect(inTopBar("top", true)).toBe(true);
    expect(inTopBar("top", false)).toBe(false);
    expect(inTopBar("side", true)).toBe(false);
    expect(inTopBar("side", false)).toBe(false);
  });
});
