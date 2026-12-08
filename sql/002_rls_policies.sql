-- Digital Heroes — Row-Level Security (RLS) Policies
-- Strict role separation: Visitor (public catalog), Customer (own records only), Administrator (full pipeline + production_outputs).
-- Note: Privileged Express endpoints using supabaseAdmin (service_role) still enforce the proof approval gate
-- (orders.files_unlocked = true) before transitioning orders to PRODUCTION/COMPLETED or issuing production file URLs.

ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE divisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_designs ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE proof_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE proof_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE production_outputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;

-- Helper: check if current authenticated user is an administrator
CREATE OR REPLACE FUNCTION is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE id = auth.uid() AND role = 'administrator'
  );
$$;

-- Catalog & Pricing Rules: readable by Visitor, Customer, and Administrator; writable only by Administrator
CREATE POLICY "Public read divisions" ON divisions FOR SELECT USING (true);
CREATE POLICY "Admin write divisions" ON divisions FOR ALL USING (is_admin()) WITH CHECK (is_admin());

CREATE POLICY "Public read templates" ON product_templates FOR SELECT USING (true);
CREATE POLICY "Admin write templates" ON product_templates FOR ALL USING (is_admin()) WITH CHECK (is_admin());

CREATE POLICY "Public read pricing" ON pricing_rules FOR SELECT USING (true);
CREATE POLICY "Admin write pricing" ON pricing_rules FOR ALL USING (is_admin()) WITH CHECK (is_admin());

-- Profiles: Customer reads/updates own profile only; Admin reads all
CREATE POLICY "Customer read own profile" ON profiles FOR SELECT USING (id = auth.uid() OR is_admin());
CREATE POLICY "Customer update own profile" ON profiles FOR UPDATE USING (id = auth.uid()) WITH CHECK (id = auth.uid());

-- Saved Designs: strictly scoped to customer_id = auth.uid() (or Admin)
CREATE POLICY "Customer manage own designs" ON saved_designs
  FOR ALL USING (customer_id = auth.uid() OR is_admin())
  WITH CHECK (customer_id = auth.uid() OR is_admin());

-- Orders & Order Items: strictly scoped to owning customer or Admin
CREATE POLICY "Customer read own orders" ON orders FOR SELECT USING (customer_id = auth.uid() OR is_admin());
CREATE POLICY "Customer create own orders" ON orders FOR INSERT WITH CHECK (customer_id = auth.uid() OR is_admin());
CREATE POLICY "Admin manage orders" ON orders FOR UPDATE USING (is_admin()) WITH CHECK (is_admin());

CREATE POLICY "Customer read own order items" ON order_items
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND (o.customer_id = auth.uid() OR is_admin()))
  );

-- Proofs & Audit Logs: Customer sees own order proofs; Admin manages revisions
CREATE POLICY "Customer read own proofs" ON proof_versions
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM orders o WHERE o.id = proof_versions.order_id AND (o.customer_id = auth.uid() OR is_admin()))
  );
CREATE POLICY "Admin manage proofs" ON proof_versions FOR ALL USING (is_admin()) WITH CHECK (is_admin());

CREATE POLICY "Customer read own audit logs" ON proof_audit_logs
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM orders o WHERE o.id = proof_audit_logs.order_id AND (o.customer_id = auth.uid() OR is_admin()))
  );

-- Production Outputs: STRICTLY ADMINISTRATOR ONLY (never exposed to Visitors or Customers)
CREATE POLICY "Admin only production outputs" ON production_outputs
  FOR ALL USING (is_admin()) WITH CHECK (is_admin());

-- Invoices: Customer reads own invoices; Admin reads/writes all
CREATE POLICY "Customer read own invoices" ON invoices
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM orders o WHERE o.id = invoices.order_id AND (o.customer_id = auth.uid() OR is_admin()))
  );
CREATE POLICY "Admin manage invoices" ON invoices FOR ALL USING (is_admin()) WITH CHECK (is_admin());
