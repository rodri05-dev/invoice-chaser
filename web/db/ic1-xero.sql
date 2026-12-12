-- Xero link: the connection table, plus Xero IDs on customers and invoices.
-- Supabase -> SQL Editor -> New query -> paste ALL of this -> Run. Safe to run twice.
create table if not exists accounting_connections (
  id uuid primary key default gen_random_uuid(),
  provider text not null unique,                          -- 'xero'
  tenant_id text not null,                                -- the Xero company we are connected to
  tenant_name text,
  refresh_token_encrypted text not null,                  -- encrypted with XERO_TOKEN_KEY; never readable here
  access_token_encrypted text,
  access_expires_at timestamptz,
  status text not null default 'connected' check (status in ('connected','needs_reconnect')),
  last_sync_at timestamptz,                               -- the next sync asks Xero only for changes after this
  last_ok_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
drop trigger if exists accounting_connections_touch on accounting_connections;
create trigger accounting_connections_touch before update on accounting_connections for each row execute function touch_updated_at();
alter table accounting_connections enable row level security;
-- No policies on purpose: only server code using the service_role key can touch this data.

alter table customers add column if not exists external_source text;
alter table customers add column if not exists external_id text;
create unique index if not exists customers_external_uidx on customers (external_source, external_id) where external_id is not null;

alter table invoices add column if not exists external_source text;
alter table invoices add column if not exists external_id text;
alter table invoices add column if not exists xero_updated_at timestamptz;   -- lets a re-run skip invoices that did not change
alter table invoices add column if not exists link_checked_at timestamptz;   -- when we last asked Xero for the pay link
create unique index if not exists invoices_external_uidx on invoices (external_source, external_id) where external_id is not null;