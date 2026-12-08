-- =============================================================================
-- Digital Heroes — R-01 Production Row-Level Security (RLS) Policies
-- Strict role separation:
--   - Visitor: public read on active catalog/pricing only
--   - Customer: strictly isolated to own records (auth.uid()), cannot mutate APPROVED design_versions
--   - Administrator: RBAC-scoped via user_roles + admin_permission_group
--   - Production/Outbox/Webhooks: strictly restricted from public & customer access
-- =============================================================================

ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;

ALTER TABLE product_divisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_materials ENABLE ROW LEVEL SECURITY;
ALTER TABLE product_options ENABLE ROW LEVEL SECURITY;
ALTER TABLE pricing_rules ENABLE ROW LEVEL SECURITY;

ALTER TABLE designs ENABLE ROW LEVEL SECURITY;
ALTER TABLE design_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE design_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE proof_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE carts ENABLE ROW LEVEL SECURITY;
ALTER TABLE cart_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;

ALTER TABLE csv_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE csv_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE production_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE generated_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;

-- -----------------------------------------------------------------------------
-- RBAC Helper Functions (SECURITY DEFINER)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION current_user_is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1 FROM user_roles
    WHERE user_id = auth.uid() AND role = 'administrator'
  );
$$;

CREATE OR REPLACE FUNCTION has_admin_permission(target_group admin_permission_group_enum)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
AS $$
  SELECT EXISTS (
    SELECT 1 FROM user_roles
    WHERE user_id = auth.uid()
      AND role = 'administrator'
      AND (admin_permission_group = 'super_admin' OR admin_permission_group = target_group)
  );
$$;

-- -----------------------------------------------------------------------------
-- DOMAIN 1: USER & ACCESS
-- -----------------------------------------------------------------------------
CREATE POLICY "Customer read own profile" ON profiles
  FOR SELECT USING (id = auth.uid() OR current_user_is_admin());
CREATE POLICY "Customer update own profile" ON profiles
  FOR UPDATE USING (id = auth.uid()) WITH CHECK (id = auth.uid());

CREATE POLICY "User read own roles" ON user_roles
  FOR SELECT USING (user_id = auth.uid() OR has_admin_permission('super_admin'));
CREATE POLICY "SuperAdmin manage roles" ON user_roles
  FOR ALL USING (has_admin_permission('super_admin')) WITH CHECK (has_admin_permission('super_admin'));

CREATE POLICY "Customer manage own addresses" ON addresses
  FOR ALL USING (user_id = auth.uid() OR current_user_is_admin())
  WITH CHECK (user_id = auth.uid() OR current_user_is_admin());

CREATE POLICY "Admin read audit logs" ON audit_logs
  FOR SELECT USING (current_user_is_admin());

-- -----------------------------------------------------------------------------
-- DOMAIN 2: PRODUCT & PRICING (Public read for active items, Admin write)
-- -----------------------------------------------------------------------------
CREATE POLICY "Public read active divisions" ON product_divisions
  FOR SELECT USING (is_active = TRUE OR current_user_is_admin());
CREATE POLICY "ProductManager write divisions" ON product_divisions
  FOR ALL USING (has_admin_permission('product_manager')) WITH CHECK (has_admin_permission('product_manager'));

CREATE POLICY "Public read active products" ON products
  FOR SELECT USING (is_active = TRUE OR current_user_is_admin());
CREATE POLICY "ProductManager write products" ON products
  FOR ALL USING (has_admin_permission('product_manager')) WITH CHECK (has_admin_permission('product_manager'));

CREATE POLICY "Public read active templates" ON product_templates
  FOR SELECT USING (is_active = TRUE OR current_user_is_admin());
CREATE POLICY "ProductManager write templates" ON product_templates
  FOR ALL USING (has_admin_permission('product_manager')) WITH CHECK (has_admin_permission('product_manager'));

CREATE POLICY "Public read active materials" ON product_materials
  FOR SELECT USING (is_active = TRUE OR current_user_is_admin());
CREATE POLICY "ProductManager write materials" ON product_materials
  FOR ALL USING (has_admin_permission('product_manager')) WITH CHECK (has_admin_permission('product_manager'));

CREATE POLICY "Public read active options" ON product_options
  FOR SELECT USING (is_active = TRUE OR current_user_is_admin());
CREATE POLICY "ProductManager write options" ON product_options
  FOR ALL USING (has_admin_permission('product_manager')) WITH CHECK (has_admin_permission('product_manager'));

CREATE POLICY "Public read active pricing" ON pricing_rules
  FOR SELECT USING (is_active = TRUE OR current_user_is_admin());
CREATE POLICY "ProductManager write pricing" ON pricing_rules
  FOR ALL USING (has_admin_permission('product_manager')) WITH CHECK (has_admin_permission('product_manager'));

-- -----------------------------------------------------------------------------
-- DOMAIN 3: DESIGN & ARTWORK (Block customer edits on APPROVED design_versions)
-- -----------------------------------------------------------------------------
CREATE POLICY "Customer manage own designs" ON designs
  FOR ALL USING (customer_id = auth.uid() OR current_user_is_admin())
  WITH CHECK (customer_id = auth.uid() OR current_user_is_admin());

CREATE POLICY "Customer read own design versions" ON design_versions
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM designs d WHERE d.id = design_versions.design_id AND (d.customer_id = auth.uid() OR current_user_is_admin()))
  );

CREATE POLICY "Customer insert own design versions" ON design_versions
  FOR INSERT WITH CHECK (
    EXISTS (SELECT 1 FROM designs d WHERE d.id = design_versions.design_id AND d.customer_id = auth.uid())
    OR has_admin_permission('designer')
  );

CREATE POLICY "Customer update unapproved own design versions" ON design_versions
  FOR UPDATE USING (
    (proof_status <> 'APPROVED' AND EXISTS (SELECT 1 FROM designs d WHERE d.id = design_versions.design_id AND d.customer_id = auth.uid()))
    OR has_admin_permission('designer')
  )
  WITH CHECK (
    (proof_status <> 'APPROVED' AND EXISTS (SELECT 1 FROM designs d WHERE d.id = design_versions.design_id AND d.customer_id = auth.uid()))
    OR has_admin_permission('designer')
  );

CREATE POLICY "Customer manage own design assets" ON design_assets
  FOR ALL USING (customer_id = auth.uid() OR current_user_is_admin())
  WITH CHECK (customer_id = auth.uid() OR current_user_is_admin());

CREATE POLICY "Customer read own proof events" ON proof_events
  FOR SELECT USING (
    EXISTS (
      SELECT 1 FROM design_versions dv
      JOIN designs d ON d.id = dv.design_id
      WHERE dv.id = proof_events.design_version_id AND (d.customer_id = auth.uid() OR current_user_is_admin())
    )
  );

CREATE POLICY "Authorized insert proof events" ON proof_events
  FOR INSERT WITH CHECK (
    EXISTS (
      SELECT 1 FROM design_versions dv
      JOIN designs d ON d.id = dv.design_id
      WHERE dv.id = proof_events.design_version_id AND (d.customer_id = auth.uid() OR current_user_is_admin())
    )
  );

-- -----------------------------------------------------------------------------
-- DOMAIN 4: QUOTE, CART & ORDER
-- -----------------------------------------------------------------------------
CREATE POLICY "Customer read own quotes" ON quotes
  FOR SELECT USING (customer_id = auth.uid() OR current_user_is_admin());
CREATE POLICY "Customer create quotes" ON quotes
  FOR INSERT WITH CHECK (customer_id = auth.uid() OR customer_id IS NULL);

CREATE POLICY "Customer manage own cart" ON carts
  FOR ALL USING (customer_id = auth.uid()) WITH CHECK (customer_id = auth.uid());

CREATE POLICY "Customer manage own cart items" ON cart_items
  FOR ALL USING (
    EXISTS (SELECT 1 FROM carts c WHERE c.id = cart_items.cart_id AND c.customer_id = auth.uid())
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM carts c WHERE c.id = cart_items.cart_id AND c.customer_id = auth.uid())
  );

CREATE POLICY "Customer read own orders" ON orders
  FOR SELECT USING (customer_id = auth.uid() OR current_user_is_admin());
CREATE POLICY "Customer create own orders" ON orders
  FOR INSERT WITH CHECK (customer_id = auth.uid() OR current_user_is_admin());
CREATE POLICY "Admin update orders" ON orders
  FOR UPDATE USING (current_user_is_admin()) WITH CHECK (current_user_is_admin());

CREATE POLICY "Customer read own order items" ON order_items
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM orders o WHERE o.id = order_items.order_id AND (o.customer_id = auth.uid() OR current_user_is_admin()))
  );

CREATE POLICY "Customer read own payments" ON payments
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM orders o WHERE o.id = payments.order_id AND (o.customer_id = auth.uid() OR has_admin_permission('finance_support')))
  );

CREATE POLICY "Customer read own invoices" ON invoices
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM orders o WHERE o.id = invoices.order_id AND (o.customer_id = auth.uid() OR has_admin_permission('finance_support')))
  );

-- -----------------------------------------------------------------------------
-- DOMAIN 5: PRODUCTION & FILE ENGINE (Restricted from public/customer access)
-- -----------------------------------------------------------------------------
CREATE POLICY "Customer manage own csv imports" ON csv_imports
  FOR ALL USING (customer_id = auth.uid() OR has_admin_permission('production_operator'))
  WITH CHECK (customer_id = auth.uid() OR has_admin_permission('production_operator'));

CREATE POLICY "Customer read own csv rows" ON csv_rows
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM csv_imports ci WHERE ci.id = csv_rows.csv_import_id AND (ci.customer_id = auth.uid() OR has_admin_permission('production_operator')))
  );

CREATE POLICY "ProductionOperator manage jobs" ON production_jobs
  FOR ALL USING (has_admin_permission('production_operator')) WITH CHECK (has_admin_permission('production_operator'));

CREATE POLICY "ProductionOperator manage generated files" ON generated_files
  FOR ALL USING (has_admin_permission('production_operator')) WITH CHECK (has_admin_permission('production_operator'));

CREATE POLICY "ProductionOperator read job events" ON job_events
  FOR SELECT USING (has_admin_permission('production_operator'));

-- -----------------------------------------------------------------------------
-- DOMAIN 6: NOTIFICATIONS, WEBHOOKS & OUTBOX QUEUE
-- -----------------------------------------------------------------------------
CREATE POLICY "Customer read own notifications" ON notifications
  FOR SELECT USING (user_id = auth.uid() OR current_user_is_admin());
CREATE POLICY "Customer mark own notifications read" ON notifications
  FOR UPDATE USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

CREATE POLICY "Admin only notification jobs" ON notification_jobs
  FOR ALL USING (current_user_is_admin()) WITH CHECK (current_user_is_admin());

CREATE POLICY "Admin only webhook events" ON payment_webhook_events
  FOR SELECT USING (has_admin_permission('finance_support'));

CREATE POLICY "Admin only outbox events" ON outbox_events
  FOR ALL USING (current_user_is_admin()) WITH CHECK (current_user_is_admin());
