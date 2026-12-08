# Digital Heroes — Backend Handover Guide (`digitalheroes.co.in`)

This document maps the frontend mock layer (`src/data/*.json` + `src/services/*.js`) to the production **Node.js + Supabase + Stripe + Xero** architecture defined in `Digital_Heroes_PRD_level 2.pdf` and `DECISIONS.md`.

---

## 1. Service-to-API Replacement Map

All React components interact strictly with `src/services/*.js` rather than raw JSON or `localStorage`. Swap each service module to `fetch` / API client calls as follows:

| Frontend Service | Mock Source | Target Node.js Endpoint(s) | Request / Response Contract |
|---|---|---|---|
| `catalogService.js` | `divisions-catalog.json`, `work-gallery.json` | `GET /api/catalog/divisions`<br>`GET /api/catalog/gallery?divisionId=` | Returns division `mm` bounds, `3mm`/`5mm` bleed/safe specs, `300`/`600 DPI`, templates, materials, finishes, placeholder rules, and gallery specimens. |
| `pricingService.js` | `pricing-rules.json` | `POST /api/pricing/quote`<br>`GET /api/orders/:id/xero-payload` | Body: `{ divisionId, widthMm, heightMm, materialId, finishId, quantity }`. Returns `{ unitExVat, setupFee, discountTier, discountAmount, subtotalExVat, vatAmount, totalIncVat }` in `GBP (£)` with `20% VAT` + `100+/250+/500+` tiers. |
| `designerAndMergeService.js` | `sample-csv-batches.json` | `POST /api/uploads/artwork`<br>`POST /api/print-engine/csv-preview`<br>`POST /api/print-engine/generate` | Validates `PDF`/`SVG`/`AI`/`PNG`, evaluates shrink-to-fit/tracking rules, and triggers server-side `OrderID_ProductType_Date_Output` PDF/PNG + CSV batch rendering. |
| `proofService.js` | `orders-and-proofs.json` (`dh_mock_db_v1`) | `GET /api/orders/:id/proofs`<br>`POST /api/orders/:id/proofs/:ver/approve`<br>`POST /api/orders/:id/proofs/:ver/request-changes`<br>`POST /api/admin/orders/:id/proofs` | Enforces `canUnlockProductionFiles`: `POST .../approve` writes `proof_audit_logs` and sets `files_unlocked = true`. |
| `orderAndDashboardService.js` | `orders-and-proofs.json` (`dh_mock_db_v1`) | `GET /api/customer/orders`, `POST /api/orders/checkout`<br>`GET /api/customer/designs`, `POST /api/customer/designs`<br>`POST /api/customer/reorder`<br>`GET /api/admin/orders`, `PATCH /api/admin/orders/:id/stage`<br>`GET /api/admin/analytics` | Customer endpoints scope strictly by `auth.uid()`; Admin endpoints require `role = 'administrator'` and block `PRODUCTION`/`COMPLETED` transitions if `files_unlocked === false`. |
| `storageService.js` | `localStorage` (`dh_mock_db_v1`) | **Remove** after API cutover | Replaced by Supabase Auth session + PostgreSQL persistence. |

---

## 2. PostgreSQL / Supabase Schema & RLS Boundaries

### Core Tables & Foreign Keys
- `profiles`: `id (uuid PK -> auth.users.id)`, `role ('customer' | 'administrator')`, `name`, `company`, `email`, `account_status`, `vat_number`, `created_at`
- `divisions`: `id (text PK)`, `name`, `short_code`, `min_width_mm`, `max_width_mm`, `min_height_mm`, `max_height_mm`, `bleed_mm`, `safe_margin_mm`, `dpi`, `vector_preferred`, `placeholder_rules (jsonb)`
- `product_templates`: `id (text PK)`, `division_id (FK -> divisions.id)`, `name`, `default_headline`, `default_subtext`
- `pricing_rules`: `id (uuid PK)`, `division_id (FK -> divisions.id)`, `setup_fee`, `rate_per_sq_cm`, `min_unit_price`, `volume_discounts (jsonb)`, `vat_rate (numeric default 0.20)`
- `saved_designs`: `id (uuid PK)`, `customer_id (FK -> profiles.id)`, `division_id (FK -> divisions.id)`, `name`, `config (jsonb)`, `artwork (jsonb)`, `approved_version`, `last_ordered_at`
- `orders`: `id (text PK)`, `customer_id (FK -> profiles.id)`, `division_id (FK -> divisions.id)`, `stage ('QUOTE'|'ORDER'|'ARTWORK'|'PROOF'|'PRODUCTION'|'COMPLETED')`, `files_unlocked (bool default false)`, `output_folder`, `created_at`
- `order_items`: `id (uuid PK)`, `order_id (FK -> orders.id)`, `width_mm`, `height_mm`, `orientation`, `material_id`, `finish_id`, `quantity`, `unit_ex_vat`, `discount_amount`, `subtotal_ex_vat`, `vat_amount`, `total_inc_vat`
- `proof_versions`: `id (uuid PK)`, `order_id (FK -> orders.id)`, `version (text: v1, v2...)`, `status ('PENDING'|'CHANGES_REQUESTED'|'APPROVED')`, `preview_storage_path`, `note`, `change_request`, `created_at`
- `proof_audit_logs`: `id (uuid PK)`, `order_id (FK -> orders.id)`, `version`, `action ('CREATED'|'CHANGES_REQUESTED'|'APPROVED'|'UNLOCKED')`, `actor_id (FK -> profiles.id)`, `created_at`
- `production_outputs`: `id (uuid PK)`, `order_id (FK -> orders.id)`, `output_folder`, `master_pdf_path`, `proof_png_path`, `csv_batch_zip_path`, `generated_at`
- `invoices`: `id (uuid PK)`, `order_id (FK -> orders.id)`, `stripe_payment_intent_id`, `xero_invoice_payload (jsonb)`, `issued_at`

### Row-Level Security (RLS) Policies
- **Visitor (Unauthenticated):** Read-only access to `divisions`, `product_templates`, `pricing_rules`, and public `work_gallery` items. Zero access to `orders`, `profiles`, `saved_designs`, or `production_outputs`.
- **Customer (`role = 'customer'`):** `SELECT` / `INSERT` / `UPDATE` on `profiles`, `saved_designs`, `orders`, `order_items`, `proof_versions`, and `invoices` **only where `customer_id = auth.uid()`**. Zero access to `production_outputs` or other customers' rows.
- **Administrator (`role = 'administrator'`):** Full read/write across `orders`, `proof_versions`, `proof_audit_logs`, `production_outputs`, and `analytics` views; `production_outputs` signed URLs are issued only when `orders.files_unlocked = true`.

---

## 3. Supabase Storage Buckets & Server-Side Processing

- `customer-uploads` *(Private)*: Stores customer-uploaded `PDF`, `SVG`, `AI`, `PNG` files and `.csv` variable-data sheets scoped by `customer_id/order_id/`.
- `proof-previews` *(Private, signed URLs)*: Stores generated `v1`, `v2`... proof PNGs/PDFs readable by the owning customer and administrators.
- `production-outputs` *(Admin-only Private)*: Stores `OrderID_ProductType_Date_Output/` containing `300 DPI` / `600 DPI` print-ready PDFs with `3mm` bleed + per-row CSV merged PDFs.
- **Node.js Print & CSV Pipeline:** Moves `designerAndMergeService.js` simulation to a server-side worker (e.g., Puppeteer / PDFKit / Sharp) that applies `shrinkToFit`, `trackingRangeEm`, and `minFontSizePt`/`maxFontSizePt` per CSV row and writes artifacts to `production-outputs`.

---

## 4. Integrations & Deployment Checklist

- **Stripe Per-Order Checkout:** Create a Checkout Session / PaymentIntent per order (no subscriptions). On `checkout.session.completed` webhook, convert `QUOTE -> ORDER`, persist `invoices`, and trigger `v1` proof generation.
- **Transactional Emails:** Send notifications on order confirmation, `v1`/`v2` proof ready, change request logged, proof approved, and job `COMPLETED`.
- **Xero Integration:** Push `buildXeroInvoicePayload(order)` (`Type: "ACCREC"`, `CurrencyCode: "GBP"`, `TaxType: "OUTPUT2"`, `LineAmountTypes: "Exclusive"`) to Xero Accounting API on order capture.
- **Deployment & Secrets:**
  - Provision a **new Supabase project** and **new Vercel account** (per PRD §15).
  - Configure `VITE_API_BASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and `XERO_CLIENT_ID`/`XERO_CLIENT_SECRET` strictly in environment variables — **never commit secrets**.
