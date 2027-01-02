import { z } from "zod";
import type { AuditHead } from "@ozeno/kernel/db";

/** What `admin audit-head` prints and `admin verify-audit --expect` reads: one line of JSON for each company. */

const line = z
  .object({
    tenant: z.string().min(1),
    company: z.string().min(1),
    event: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    at: z.string().nullable(),
  })
  .strict();

export class AuditFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditFileError";
  }
}

export function auditLine(head: AuditHead): string {
  return JSON.stringify({ tenant: head.tenantId, company: head.companyId, event: head.seq, hash: head.hash, at: head.at });
}

/** Refuses a file it cannot read whole. One that was cut off or is empty must not pass for a check. */
export function readAuditFile(text: string): readonly AuditHead[] {
  const heads = text
    .split("\n")
    .map((raw, index) => ({ raw: raw.trim(), number: index + 1 }))
    .filter(({ raw }) => raw !== "")
    .map(({ raw, number }): AuditHead => {
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        json = undefined;
      }
      const parsed = line.safeParse(json);
      if (!parsed.success) {
        throw new AuditFileError(`Line ${number} of the kept file is not a line of audit-head`);
      }
      const { tenant, company, event, hash, at } = parsed.data;
      return { tenantId: tenant, companyId: company, seq: event, hash, at };
    });
  if (heads.length === 0) {
    throw new AuditFileError("The kept file holds no line of audit-head, so there is nothing to compare with");
  }
  if (new Set(heads.map((head) => JSON.stringify([head.tenantId, head.companyId]))).size !== heads.length) {
    throw new AuditFileError("The kept file names a company twice. Compare with the output of one run of audit-head");
  }
  return heads;
}
