import type { AccountDto, WorkspaceDto } from "./api";

/** What a new document may use: only active records, in the order people look for them. */

export interface Option {
  readonly value: string;
  readonly label: string;
}

/** The accounts of the workspace, an absent list as an empty one. */
interface Accounts extends Pick<WorkspaceDto, "settingAccounts"> {
  readonly accounts: readonly AccountDto[];
}

const byLabel = (a: Option, b: Option) => a.label.localeCompare(b.label);

const accountOptions = (data: Pick<Accounts, "accounts">, fits: (account: AccountDto) => boolean): readonly Option[] =>
  data.accounts.filter((account) => account.isActive && fits(account)).map((account) => ({ value: account.id, label: `${account.code} ${account.name}` })).sort(byLabel);

export const accountsOfType = (data: Pick<Accounts, "accounts">, type: string): readonly Option[] => accountOptions(data, (account) => account.type === type);

/** Bank and cash: where money can come in or go out. */
export function moneyAccounts(data: Accounts): readonly Option[] {
  const kept = data.settingAccounts;
  const others = new Set([kept?.arAccountId, kept?.taxReceivableAccountId, kept?.inventoryAssetAccountId]);
  return accountOptions(data, (account) => account.type === "asset" && !others.has(account.id));
}

/** Every account that documents do not keep by themselves. The server refuses the others too. */
export function freeAccounts(data: Accounts): readonly Option[] {
  const kept = data.settingAccounts;
  const others = new Set([kept?.arAccountId, kept?.apAccountId, kept?.inventoryAssetAccountId, kept?.stockInterimAccountId]);
  return accountOptions(data, (account) => !others.has(account.id));
}
