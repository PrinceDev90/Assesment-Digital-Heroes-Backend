-- Digital Heroes Web-to-Print Platform — Initial PostgreSQL / Supabase Schema
-- Aligned with DECISIONS.md (GBP £, 20% VAT, mm bounds, 3mm bleed / 5mm safe zone, 6 divisions)

-- Enums
CREATE TYPE user_role AS ENUM ('visitor', 'customer', 'administrator');
CREATE TYPE order_stage AS ENUM ('QUOTE', 'ORDER', 'ARTWORK', 'PROOF', 'PRODUCTION', 'COMPLETED');
CREATE TYPE proof_status AS ENUM ('PENDING', 'CHANGES_REQUESTED', 'APPROVED');
CREATE TYPE audit_action AS ENUM ('CREATED', 'CHANGES_REQUESTED', 'APPROVED', 'UNLOCKED');

-- 1. User Profiles (extends Supabase auth.users)
CREATE TABLE IF NOT EXISTS profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role user_role NOT NULL DEFAULT 'customer',
  name TEXT NOT NULL,
  company TEXT DEFAULT '',
  email TEXT NOT NULL UNIQUE,
  account_status TEXT NOT NULL DEFAULT 'STANDARD',
  vat_number TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Six Print Divisions (Parameter-driven catalog; no SKU-per-size bloat)
CREATE TABLE IF NOT EXISTS divisions (
  id TEXT PRIMARY KEY CHECK (
    id IN (
      'labels-stickers',
      'race-event-numbers',
      'mtb-boards',
      'stamps',
      'trophies',
      'laser-cut-work'
    )
  ),
  name TEXT NOT NULL,
  short_code TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  min_width_mm NUMERIC(8,2) NOT NULL,
  max_width_mm NUMERIC(8,2) NOT NULL,
  min_height_mm NUMERIC(8,2) NOT NULL,
  max_height_mm NUMERIC(8,2) NOT NULL,
  default_width_mm NUMERIC(8,2) NOT NULL,
  default_height_mm NUMERIC(8,2) NOT NULL,
  orientations JSONB NOT NULL DEFAULT '[]'::jsonb,
  materials JSONB NOT NULL DEFAULT '[]'::jsonb,
  finishes JSONB NOT NULL DEFAULT '[]'::jsonb,
  bleed_mm NUMERIC(5,2) NOT NULL DEFAULT 3.00,
  safe_margin_mm NUMERIC(5,2) NOT NULL DEFAULT 5.00,
  dpi INTEGER NOT NULL DEFAULT 300,
  vector_preferred BOOLEAN NOT NULL DEFAULT FALSE,
  supports_csv_merge BOOLEAN NOT NULL DEFAULT FALSE,
  allowed_upload_formats JSONB NOT NULL DEFAULT '["PDF","SVG","AI","PNG"]'::jsonb,
  placeholder_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Product Templates per Division
CREATE TABLE IF NOT EXISTS product_templates (
  id TEXT PRIMARY KEY,
  division_id TEXT NOT NULL REFERENCES divisions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  default_headline TEXT NOT NULL,
  default_subtext TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Pricing, Volume Discounts (100+ / 250+ / 500+) & 20% VAT Rules
CREATE TABLE IF NOT EXISTS pricing_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  division_id TEXT NOT NULL UNIQUE REFERENCES divisions(id) ON DELETE CASCADE,
  currency TEXT NOT NULL DEFAULT 'GBP',
  vat_rate NUMERIC(5,4) NOT NULL DEFAULT 0.2000,
  setup_fee NUMERIC(10,2) NOT NULL,
  rate_per_sq_cm NUMERIC(10,5) NOT NULL,
  min_unit_price NUMERIC(10,2) NOT NULL,
  volume_discounts JSONB NOT NULL DEFAULT '[
    {"minQty": 500, "discountRate": 0.25, "label": "25% Volume Tier (500+)"},
    {"minQty": 250, "discountRate": 0.18, "label": "18% Volume Tier (250+)"},
    {"minQty": 100, "discountRate": 0.10, "label": "10% Volume Tier (100+)"}
  ]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Saved Customer Designs (1-Click Reorder)
CREATE TABLE IF NOT EXISTS saved_designs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  division_id TEXT NOT NULL REFERENCES divisions(id),
  name TEXT NOT NULL,
  config JSONB NOT NULL,
  artwork JSONB NOT NULL,
  approved_version TEXT NOT NULL DEFAULT 'draft',
  last_ordered_at DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. Orders (Transactional, per-order; no subscriptions)
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id UUID NOT NULL REFERENCES profiles(id) ON DELETE RESTRICT,
  division_id TEXT NOT NULL REFERENCES divisions(id),
  product_title TEXT NOT NULL,
  stage order_stage NOT NULL DEFAULT 'QUOTE',
  files_unlocked BOOLEAN NOT NULL DEFAULT FALSE,
  output_folder TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Order Line Items (Dynamic mm config + GBP pricing snapshot)
CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  width_mm NUMERIC(8,2) NOT NULL,
  height_mm NUMERIC(8,2) NOT NULL,
  orientation TEXT NOT NULL,
  material_id TEXT NOT NULL,
  material_name TEXT NOT NULL,
  finish_id TEXT NOT NULL,
  finish_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity >= 1),
  unit_ex_vat NUMERIC(10,2) NOT NULL,
  discount_label TEXT NOT NULL DEFAULT 'Standard Rate',
  discount_amount NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  subtotal_ex_vat NUMERIC(10,2) NOT NULL,
  vat_amount NUMERIC(10,2) NOT NULL,
  total_inc_vat NUMERIC(10,2) NOT NULL,
  artwork JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- 8. Versioned Proofs (v1, v2, ...)
CREATE TABLE IF NOT EXISTS proof_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  status proof_status NOT NULL DEFAULT 'PENDING',
  preview_storage_path TEXT,
  note TEXT DEFAULT '',
  change_request TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, version)
);

-- 9. Proof Approval Audit Log
CREATE TABLE IF NOT EXISTS proof_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  version TEXT NOT NULL,
  action audit_action NOT NULL,
  actor_id UUID REFERENCES profiles(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Production Outputs (Admin-only; OrderID_ProductType_Date_Output)
CREATE TABLE IF NOT EXISTS production_outputs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  output_folder TEXT NOT NULL,
  master_pdf_path TEXT,
  proof_png_path TEXT,
  csv_batch_zip_path TEXT,
  row_count INTEGER NOT NULL DEFAULT 0,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. Invoices & Xero-Ready Payloads
CREATE TABLE IF NOT EXISTS invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  stripe_payment_intent_id TEXT,
  xero_invoice_payload JSONB NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_stage ON orders(stage);
CREATE INDEX IF NOT EXISTS idx_orders_division_id ON orders(division_id);
CREATE INDEX IF NOT EXISTS idx_saved_designs_customer_id ON saved_designs(customer_id);
CREATE INDEX IF NOT EXISTS idx_proof_versions_order_id ON proof_versions(order_id);
CREATE INDEX IF NOT EXISTS idx_proof_audit_logs_order_id ON proof_audit_logs(order_id);
