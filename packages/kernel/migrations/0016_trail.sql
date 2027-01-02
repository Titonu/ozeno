-- The Trail of a record (specs/record-page.spec.md §4)

-- ---- Reading a record's events without reading the company's history ---------------------------
-- The chain and its triggers do not change.
CREATE INDEX audit_events_record ON ozeno.audit_events (tenant_id, company_id, entity, record_id, seq);
-- Finds the run an event belongs to: the first command event after it.
CREATE INDEX audit_events_runs ON ozeno.audit_events (tenant_id, company_id, seq) WHERE entity = 'command';

-- ---- What a proposal is about ------------------------------------------------------------------
-- Written with the proposal and never changed. Not a business table: it says nothing an action changes.

CREATE TABLE ozeno.proposal_subjects (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  proposal_id text NOT NULL,
  entity text NOT NULL CHECK (entity IN ('sales_order', 'purchase_order', 'invoice')),
  record_id text NOT NULL CHECK (btrim(record_id) <> ''),
  -- The step of "Where it stands" the proposal would change.
  step text NOT NULL CHECK (step IN ('order', 'goods', 'document', 'payment')),
  PRIMARY KEY (tenant_id, company_id, proposal_id, entity, record_id),
  FOREIGN KEY (tenant_id, company_id, proposal_id) REFERENCES ozeno.proposals
);
CREATE INDEX proposal_subjects_record ON ozeno.proposal_subjects (tenant_id, company_id, entity, record_id);

-- proposals.created_at is the start time of the transaction that inserted it, and the app cannot set it.
CREATE FUNCTION ozeno.guard_proposal_subject() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ozeno.proposals p
                  WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.proposal_id
                    AND p.created_at = now()) THEN
    RAISE EXCEPTION 'A proposal gets its subjects only in the transaction that submits it' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_proposal_subject BEFORE INSERT ON ozeno.proposal_subjects
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_proposal_subject();
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON ozeno.proposal_subjects
  FOR EACH ROW EXECUTE FUNCTION ozeno.reject_change();

-- ---- Notes -------------------------------------------------------------------------------------
-- A note belongs to one record. It is never edited. Removing it deletes the text and keeps the row.

CREATE TABLE ozeno.record_notes (
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  id text NOT NULL CHECK (btrim(id) <> ''),
  entity text NOT NULL CHECK (entity IN ('sales_order', 'purchase_order', 'invoice')),
  record_id text NOT NULL CHECK (btrim(record_id) <> ''),
  author_id text NOT NULL,
  body text CHECK (length(body) BETWEEN 1 AND 2000 AND btrim(body) <> ''),
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  removed_by text,
  PRIMARY KEY (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES ozeno.companies,
  CHECK ((body IS NULL) = (removed_at IS NOT NULL)),
  CHECK ((removed_at IS NULL) = (removed_by IS NULL))
);
CREATE INDEX record_notes_record ON ozeno.record_notes (tenant_id, company_id, entity, record_id);

CREATE FUNCTION ozeno.guard_note() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE removal text[] := ARRAY['body', 'removed_at', 'removed_by'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Notes are never deleted' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.removed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Note % is already removed', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  -- With the table's checks, this leaves one possible update: the text goes and the removal is recorded.
  IF NEW.body IS NOT NULL OR to_jsonb(NEW) - removal <> to_jsonb(OLD) - removal THEN
    RAISE EXCEPTION 'A note cannot be edited, only removed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER guard_note BEFORE UPDATE OR DELETE ON ozeno.record_notes
  FOR EACH ROW EXECUTE FUNCTION ozeno.guard_note();
CREATE TRIGGER record_change AFTER INSERT OR UPDATE OR DELETE ON ozeno.record_notes FOR EACH ROW
  WHEN (current_setting('app.record_changes', true) = 'on') EXECUTE FUNCTION ozeno.record_change();

DO $$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['proposal_subjects', 'record_notes'] LOOP
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ozeno.%I FOR EACH STATEMENT EXECUTE FUNCTION ozeno.reject_change()', name);
    EXECUTE format('ALTER TABLE ozeno.%I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE ozeno.%I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('CREATE POLICY scope ON ozeno.%I USING (ozeno.in_scope(tenant_id, company_id)) WITH CHECK (ozeno.in_scope(tenant_id, company_id))', name);
  END LOOP;
END
$$;
GRANT SELECT, INSERT ON ozeno.proposal_subjects TO ozeno_app;
-- The dates are not insertable, and only the removal can be updated.
GRANT SELECT,
      INSERT (tenant_id, company_id, id, entity, record_id, author_id, body),
      UPDATE (body, removed_at, removed_by)
  ON ozeno.record_notes TO ozeno_app;

-- ---- Who did it --------------------------------------------------------------------------------
-- The emails of the given users who are members of the company now, and only for a session that is
-- itself a member of it. Nobody gets the list of members from this: the caller names the ids, and at
-- most 100 of them. It writes nothing, so a read-only transaction can call it.
CREATE FUNCTION ozeno_auth.member_emails(p_token_hash bytea, p_tenant text, p_company text, p_user_ids text[])
RETURNS TABLE (user_id text, email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT u.id, u.email
    FROM ozeno_auth.memberships m JOIN ozeno_auth.users u ON u.id = m.user_id
   WHERE m.tenant_id = p_tenant AND m.company_id = p_company
     AND m.user_id = ANY (p_user_ids)
     AND cardinality(p_user_ids) <= 100
     AND EXISTS (SELECT 1 FROM ozeno_auth.sessions s
                   JOIN ozeno_auth.memberships mine ON mine.user_id = s.user_id
                  WHERE s.token_hash = p_token_hash
                    AND s.last_seen_at > now() - interval '12 hours'
                    AND s.created_at > now() - interval '7 days'
                    AND mine.tenant_id = p_tenant AND mine.company_id = p_company)
$$;
REVOKE ALL ON FUNCTION ozeno_auth.member_emails(bytea, text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ozeno_auth.member_emails(bytea, text, text, text[]) TO ozeno_app;
