/** Whether this install sends notifications, and whom a push service may write to about them (specs/phone.spec.md §6). */

export class PushSettingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushSettingError";
  }
}

/** The contact, or undefined when notifications are off: switched off, or nothing to give. `origin` is the public one. */
export function pushContact(push: string | undefined, contact: string | undefined, origin: string | undefined): string | undefined {
  const [choice, address] = [push?.trim() ?? "", contact?.trim() ?? ""];
  if (choice !== "" && choice !== "on" && choice !== "off") {
    throw new PushSettingError("OZENO_PUSH must be off, or left out");
  }
  if (address !== "" && !/^mailto:[^\s@<>"?&,:;]+@[^\s@<>"?&,:;]+$/.test(address)) {
    throw new PushSettingError("OZENO_PUSH_CONTACT must be one email address after mailto:, e.g. mailto:admin@example.com");
  }
  if (choice === "off") {
    return undefined;
  }
  return address !== "" ? address : origin?.startsWith("https://") === true ? origin : undefined;
}
