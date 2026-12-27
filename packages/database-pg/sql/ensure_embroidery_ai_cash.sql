-- Embroidery AI flag + factory cash + user stamps (idempotent).

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS embroidery_ai_allowed boolean NOT NULL DEFAULT false;

ALTER TABLE embroidery_customer_orders ADD COLUMN IF NOT EXISTS created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE embroidery_jobs ADD COLUMN IF NOT EXISTS created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE embroidery_deliveries ADD COLUMN IF NOT EXISTS created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE factory_job_bills ADD COLUMN IF NOT EXISTS created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE factory_ledger_entries ADD COLUMN IF NOT EXISTS created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE factory_expenses ADD COLUMN IF NOT EXISTS created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE factory_inward_challans ADD COLUMN IF NOT EXISTS created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE factory_outward_challans ADD COLUMN IF NOT EXISTS created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS factory_cash_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES pops_branches(id) ON DELETE CASCADE,
  opened_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  closed_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  opening_float_pkr integer NOT NULL DEFAULT 0,
  counted_cash_pkr integer,
  expected_cash_pkr integer,
  over_short_pkr integer,
  status text NOT NULL DEFAULT 'open',
  notes text
);

CREATE INDEX IF NOT EXISTS factory_cash_sessions_org_branch_idx
  ON factory_cash_sessions (organization_id, branch_id, status);

CREATE TABLE IF NOT EXISTS factory_cash_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES pops_branches(id) ON DELETE CASCADE,
  session_id uuid REFERENCES factory_cash_sessions(id) ON DELETE SET NULL,
  movement_date text NOT NULL,
  type text NOT NULL,
  amount_pkr integer NOT NULL,
  reason text,
  party_id uuid REFERENCES factory_parties(id) ON DELETE SET NULL,
  job_bill_id uuid REFERENCES factory_job_bills(id) ON DELETE SET NULL,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS factory_cash_movements_org_branch_date_idx
  ON factory_cash_movements (organization_id, branch_id, movement_date);

CREATE TABLE IF NOT EXISTS factory_job_bill_collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  branch_id uuid NOT NULL REFERENCES pops_branches(id) ON DELETE CASCADE,
  bill_id uuid NOT NULL REFERENCES factory_job_bills(id) ON DELETE CASCADE,
  party_id uuid NOT NULL REFERENCES factory_parties(id) ON DELETE RESTRICT,
  collection_date text NOT NULL,
  amount_pkr integer NOT NULL,
  pay_mode text NOT NULL DEFAULT 'cash',
  notes text,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS factory_job_bill_collections_bill_idx
  ON factory_job_bill_collections (bill_id);

ALTER TABLE factory_attendance ADD COLUMN IF NOT EXISTS check_in_at timestamptz;
ALTER TABLE factory_attendance ADD COLUMN IF NOT EXISTS check_out_at timestamptz;
ALTER TABLE factory_attendance ADD COLUMN IF NOT EXISTS overtime_hours numeric(6,2) NOT NULL DEFAULT 0;
ALTER TABLE factory_attendance ADD COLUMN IF NOT EXISTS overtime_pkr integer NOT NULL DEFAULT 0;
