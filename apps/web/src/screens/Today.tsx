import type { ScreenProps } from "./shared";
import { TrialBalance } from "./TrialBalance";

export function Today({ data, can }: ScreenProps) {
  if (!can("accounting:read")) {
    return <h1 className="oz-display">Choose a page from the menu to start</h1>;
  }
  return (
    <>
      <h1 className="oz-display">{data.trialBalance.isBalanced ? "The ledger balances" : "The ledger does not balance"}</h1>
      <TrialBalance data={data} />
    </>
  );
}
