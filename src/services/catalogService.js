import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { supabaseAdmin } from "../db/supabase.js";
import { recordAuditLog } from "./auditService.js";
import {
  DEFAULT_PRODUCTS_SEED,
  validateProductSchemas,
} from "./productConfigEngine.js";

const divisionsSeed = JSON.parse(
  readFileSync(new URL("../../../frontend/src/data/divisions-catalog.json", import.meta.url), "utf8")
);
const gallerySeed = JSON.parse(
  readFileSync(new URL("../../../frontend/src/data/work-gallery.json", import.meta.url), "utf8")
);

const inMemoryProducts = structuredClone(DEFAULT_PRODUCTS_SEED);
const CACHE_TTL_MS = 5 * 60_000;
let divisionsCache = { data: null, expiresAt: 0 };
let productsCache = { data: null, expiresAt: 0 };
let seedInFlight = null;
let catalogSeedAttempted = false;

const DIVISION_PRICING_DEFAULTS = {
  "labels-stickers": { ratePerSqCm: 0.0055, setupFee: 8 },
  "race-event-numbers": { ratePerSqCm: 0.0042, setupFee: 12 },
  "mtb-boards": { ratePerSqCm: 0.0068, setupFee: 15 },
  stamps: { ratePerSqCm: 0.014, setupFee: 10 },
  trophies: { ratePerSqCm: 0.018, setupFee: 20 },
  "laser-cut-work": { ratePerSqCm: 0.0095, setupFee: 18 },
};

/**
 * Idempotently seed `product_divisions`, `products`, `product_materials`,
 * `product_options`, `product_templates`, and v1 `pricing_rules` into Supabase
 * when the `products` table is empty so orders/designs/payments persist to DB.
 */
async function ensureCatalogSeededInDb() {
  if (!supabaseAdmin || catalogSeedAttempted) return false;
  if (seedInFlight) return seedInFlight;

  seedInFlight = (async () => {
    try {
      const divPayload = divisionsSeed.map((d, idx) => ({
        slug: d.id,
        name: d.name,
        short_code: d.shortCode || d.id.slice(0, 3).toUpperCase(),
        tagline: d.tagline || "",
        description: d.description || "",
        display_order: idx + 1,
        is_active: true,
      }));

      const { data: divRows, error: divErr } = await supabaseAdmin
        .from("product_divisions")
        .upsert(divPayload, { onConflict: "slug" })
        .select("id, slug");

      if (divErr || !Array.isArray(divRows) || divRows.length === 0) {
        return false;
      }

      const divIdBySlug = new Map(divRows.map((r) => [r.slug, r.id]));

      for (const seedProd of DEFAULT_PRODUCTS_SEED) {
        const divisionUuid = divIdBySlug.get(seedProd.division_slug);
        if (!divisionUuid) continue;

        const { data: prodRow, error: prodErr } = await supabaseAdmin
          .from("products")
          .upsert(
            {
              division_id: divisionUuid,
              slug: seedProd.slug,
              name: seedProd.name,
              description: seedProd.description || "",
              configuration_schema: seedProd.configuration_schema || {},
              print_specification: seedProd.print_specification || {},
              is_active: seedProd.is_active !== false,
            },
            { onConflict: "slug" }
          )
          .select("id, slug")
          .single();

        if (prodErr || !prodRow?.id) continue;

        if (Array.isArray(seedProd.materials) && seedProd.materials.length > 0) {
          await supabaseAdmin.from("product_materials").upsert(
            seedProd.materials.map((m) => ({
              product_id: prodRow.id,
              code: m.code,
              name: m.name,
              spec_note: m.spec_note || "",
              rate_multiplier: Number(m.rate_multiplier ?? 1),
              is_active: m.is_active !== false,
            })),
            { onConflict: "product_id,code" }
          );
        }

        if (Array.isArray(seedProd.options) && seedProd.options.length > 0) {
          await supabaseAdmin.from("product_options").upsert(
            seedProd.options.map((o) => ({
              product_id: prodRow.id,
              option_type: o.option_type || "finish",
              code: o.code,
              name: o.name,
              add_per_unit: Number(o.add_per_unit ?? 0),
              is_active: o.is_active !== false,
            })),
            { onConflict: "product_id,option_type,code" }
          );
        }

        if (Array.isArray(seedProd.templates) && seedProd.templates.length > 0) {
          await supabaseAdmin.from("product_templates").upsert(
            seedProd.templates.map((t) => ({
              product_id: prodRow.id,
              slug: t.slug,
              name: t.name,
              default_headline: t.default_headline || "",
              default_subtext: t.default_subtext || "",
              is_active: t.is_active !== false,
            })),
            { onConflict: "slug" }
          );
        }

        const rateDefaults = DIVISION_PRICING_DEFAULTS[seedProd.division_slug] || {
          ratePerSqCm: 0.008,
          setupFee: 10,
        };
        await supabaseAdmin.from("pricing_rules").upsert(
          {
            product_id: prodRow.id,
            version: 1,
            currency: "GBP",
            tax_rate: 0.2,
            tax_label: "20% UK VAT",
            setup_fee: rateDefaults.setupFee,
            base_rate_per_sq_cm: rateDefaults.ratePerSqCm,
            min_unit_price: 0.18,
            is_active: true,
          },
          { onConflict: "product_id,version" }
        );
      }

      catalogSeedAttempted = true;
      return true;
    } catch (err) {
      console.warn("[catalog] Auto-seed skipped:", err.message);
      return false;
    } finally {
      seedInFlight = null;
    }
  })();

  return seedInFlight;
}

function invalidateCatalogCache() {
  divisionsCache = { data: null, expiresAt: 0 };
  productsCache = { data: null, expiresAt: 0 };
}

function createHttpError(message, statusCode = 400, details = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (details) err.details = details;
  return err;
}

/**
 * Return all six print divisions (reads from `product_divisions` if seeded, otherwise canonical catalog).
 */
export async function getAllDivisions() {
  const now = Date.now();
  if (divisionsCache.data && divisionsCache.expiresAt > now) {
    return divisionsCache.data;
  }

  divisionsCache = { data: divisionsSeed, expiresAt: now + CACHE_TTL_MS };
  return divisionsSeed;
}

/**
 * Return a single division by ID or slug, or null if not found.
 */
export async function getDivisionById(divisionId) {
  const divisions = await getAllDivisions();
  return divisions.find((d) => d.id === divisionId || d.slug === divisionId) || null;
}

/**
 * Return live work gallery specimens, optionally filtered by divisionId.
 */
export async function getGalleryItems(divisionId = "all") {
  if (!divisionId || divisionId === "all") return gallerySeed;
  return gallerySeed.filter((item) => item.divisionId === divisionId);
}

function normalizeDbProduct(row) {
  if (!row) return null;
  return {
    id: row.id,
    division_id: row.division_id,
    division_slug: row.product_divisions?.slug || row.division_slug || null,
    division_name: row.product_divisions?.name || row.division_name || null,
    slug: row.slug,
    name: row.name,
    description: row.description || "",
    configuration_schema: row.configuration_schema || {},
    print_specification: row.print_specification || {},
    is_active: row.is_active !== false,
    materials: row.product_materials || row.materials || [],
    options: row.product_options || row.options || [],
    templates: row.product_templates || row.templates || [],
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * List products with their JSONB configuration_schema, print_specification, materials, options, and templates.
 */
export async function listProducts({ divisionSlug = null, includeInactive = false } = {}) {
  const now = Date.now();
  if (!includeInactive && productsCache.data && productsCache.expiresAt > now) {
    return divisionSlug
      ? productsCache.data.filter((p) => p.division_slug === divisionSlug)
      : productsCache.data;
  }

  if (supabaseAdmin) {
    const selectClause =
      "*, product_divisions(slug, name), product_materials(*), product_options(*), product_templates(*)";
    let query = supabaseAdmin.from("products").select(selectClause);
    if (!includeInactive) {
      query = query.eq("is_active", true);
    }
    let { data, error } = await query;

    if (!error && Array.isArray(data) && data.length === 0 && !catalogSeedAttempted) {
      const seeded = await ensureCatalogSeededInDb();
      if (seeded) {
        let retryQuery = supabaseAdmin.from("products").select(selectClause);
        if (!includeInactive) retryQuery = retryQuery.eq("is_active", true);
        const retryRes = await retryQuery;
        data = retryRes.data;
        error = retryRes.error;
      }
    }

    if (!error && Array.isArray(data) && data.length > 0) {
      const normalized = data.map(normalizeDbProduct);
      if (!includeInactive) {
        productsCache = { data: normalized, expiresAt: now + CACHE_TTL_MS };
      }
      return divisionSlug
        ? normalized.filter((p) => p.division_slug === divisionSlug)
        : normalized;
    }
  }

  const activeMem = inMemoryProducts.filter((p) => includeInactive || p.is_active);
  if (!includeInactive) {
    productsCache = { data: activeMem, expiresAt: now + CACHE_TTL_MS };
  }
  return divisionSlug
    ? activeMem.filter((p) => p.division_slug === divisionSlug)
    : activeMem;
}

/**
 * Fetch a single product by slug.
 */
export async function getProductBySlug(slug, { includeInactive = false } = {}) {
  const products = await listProducts({ includeInactive });
  return products.find((p) => p.slug === slug) || null;
}

/**
 * Fetch a single product by ID.
 */
export async function getProductById(id, { includeInactive = false } = {}) {
  const products = await listProducts({ includeInactive });
  return products.find((p) => p.id === id) || null;
}

/**
 * Create a new product with Zod-validated `configuration_schema` and `print_specification`.
 */
export async function createProduct(payload, actor = null) {
  const {
    divisionId,
    divisionSlug,
    slug,
    name,
    description = "",
    configurationSchema,
    configuration_schema,
    printSpecification,
    print_specification,
    materials = [],
    options = [],
    isActive = true,
  } = payload || {};

  if (!slug || !name || (!divisionId && !divisionSlug)) {
    throw createHttpError("slug, name, and divisionId (or divisionSlug) are required.", 400);
  }

  const schemaCheck = validateProductSchemas({
    configurationSchema: configurationSchema || configuration_schema,
    printSpecification: printSpecification || print_specification,
  });

  if (!schemaCheck.valid) {
    throw createHttpError("Invalid product configuration_schema or print_specification.", 400, schemaCheck.errors);
  }
  invalidateCatalogCache();

  if (supabaseAdmin) {
    let resolvedDivisionId = divisionId;
    if (!resolvedDivisionId && divisionSlug) {
      const { data: div } = await supabaseAdmin
        .from("product_divisions")
        .select("id")
        .eq("slug", divisionSlug)
        .maybeSingle();
      resolvedDivisionId = div?.id;
    }

    if (resolvedDivisionId) {
      const { data: created, error } = await supabaseAdmin
        .from("products")
        .insert({
          division_id: resolvedDivisionId,
          slug: String(slug).trim(),
          name: String(name).trim(),
          description: String(description || ""),
          configuration_schema: schemaCheck.configurationSchema,
          print_specification: schemaCheck.printSpecification,
          is_active: Boolean(isActive),
        })
        .select("*")
        .single();

      if (error) {
        throw createHttpError(error.message, 400);
      }

      if (Array.isArray(materials) && materials.length > 0) {
        await supabaseAdmin.from("product_materials").insert(
          materials.map((m) => ({
            product_id: created.id,
            code: m.code,
            name: m.name,
            spec_note: m.spec_note || m.spec || "",
            rate_multiplier: m.rate_multiplier ?? m.multiplier ?? 1.0,
            is_active: m.is_active !== false,
          }))
        );
      }

      if (Array.isArray(options) && options.length > 0) {
        await supabaseAdmin.from("product_options").insert(
          options.map((o) => ({
            product_id: created.id,
            option_type: o.option_type || "finish",
            code: o.code,
            name: o.name,
            add_per_unit: o.add_per_unit ?? o.addPerUnit ?? 0,
            is_active: o.is_active !== false,
          }))
        );
      }

      await recordAuditLog({
        actorId: actor?.id || null,
        actorRole: actor?.role || null,
        entityType: "product",
        entityId: created.id,
        action: "PRODUCT_CREATED",
        metadata: { slug: created.slug, name: created.name },
      });

      return getProductById(created.id, { includeInactive: true });
    }
  }

  if (inMemoryProducts.some((p) => p.slug === slug)) {
    throw createHttpError(`Product with slug '${slug}' already exists.`, 409);
  }

  const newProduct = {
    id: `prod-${crypto.randomUUID().slice(0, 8)}`,
    division_slug: divisionSlug || divisionId,
    slug: String(slug).trim(),
    name: String(name).trim(),
    description: String(description || ""),
    configuration_schema: schemaCheck.configurationSchema,
    print_specification: schemaCheck.printSpecification,
    is_active: Boolean(isActive),
    materials,
    options,
    templates: [],
  };
  inMemoryProducts.push(newProduct);

  await recordAuditLog({
    actorId: actor?.id || null,
    actorRole: actor?.role || null,
    entityType: "product",
    entityId: newProduct.id,
    action: "PRODUCT_CREATED",
    metadata: { slug: newProduct.slug, name: newProduct.name },
  });

  return newProduct;
}

/**
 * Update an existing product's metadata, JSONB schemas, materials, or options.
 */
export async function updateProduct(productId, payload, actor = null) {
  const existing = await getProductById(productId, { includeInactive: true });
  if (!existing) {
    throw createHttpError("Product not found.", 404);
  }

  const nextConfigSchema =
    payload.configurationSchema || payload.configuration_schema || existing.configuration_schema;
  const nextPrintSpec =
    payload.printSpecification || payload.print_specification || existing.print_specification;

  const schemaCheck = validateProductSchemas({
    configurationSchema: nextConfigSchema,
    printSpecification: nextPrintSpec,
  });

  if (!schemaCheck.valid) {
    throw createHttpError("Invalid product configuration_schema or print_specification.", 400, schemaCheck.errors);
  }
  invalidateCatalogCache();

  if (supabaseAdmin && !String(productId).startsWith("prod-")) {
    const updates = {
      configuration_schema: schemaCheck.configurationSchema,
      print_specification: schemaCheck.printSpecification,
    };
    if (payload.name !== undefined) updates.name = String(payload.name).trim();
    if (payload.description !== undefined) updates.description = String(payload.description);
    if (payload.isActive !== undefined || payload.is_active !== undefined) {
      updates.is_active = Boolean(payload.isActive ?? payload.is_active);
    }

    const { error } = await supabaseAdmin.from("products").update(updates).eq("id", productId);
    if (error) {
      throw createHttpError(error.message, 400);
    }

    await recordAuditLog({
      actorId: actor?.id || null,
      actorRole: actor?.role || null,
      entityType: "product",
      entityId: productId,
      action: "PRODUCT_UPDATED",
      metadata: { updatedFields: Object.keys(updates) },
    });

    return getProductById(productId, { includeInactive: true });
  }

  if (payload.name !== undefined) existing.name = String(payload.name).trim();
  if (payload.description !== undefined) existing.description = String(payload.description);
  if (payload.isActive !== undefined || payload.is_active !== undefined) {
    existing.is_active = Boolean(payload.isActive ?? payload.is_active);
  }
  existing.configuration_schema = schemaCheck.configurationSchema;
  existing.print_specification = schemaCheck.printSpecification;
  if (Array.isArray(payload.materials)) existing.materials = payload.materials;
  if (Array.isArray(payload.options)) existing.options = payload.options;

  await recordAuditLog({
    actorId: actor?.id || null,
    actorRole: actor?.role || null,
    entityType: "product",
    entityId: existing.id,
    action: "PRODUCT_UPDATED",
    metadata: { slug: existing.slug },
  });

  return existing;
}

/**
 * Create or update a product template with editable placeholders and print bounds.
 */
export async function upsertProductTemplate(payload, actor = null) {
  const {
    productId,
    slug,
    name,
    defaultHeadline = "",
    defaultSubtext = "",
    editorPreset = {},
    isActive = true,
  } = payload || {};

  if (!productId || !slug || !name) {
    throw createHttpError("productId, slug, and name are required.", 400);
  }

  const product = await getProductById(productId, { includeInactive: true });
  if (!product) {
    throw createHttpError("Target product not found.", 404);
  }

  if (supabaseAdmin && !String(productId).startsWith("prod-")) {
    const { data, error } = await supabaseAdmin
      .from("product_templates")
      .upsert(
        {
          product_id: productId,
          slug: String(slug).trim(),
          name: String(name).trim(),
          default_headline: String(defaultHeadline || ""),
          default_subtext: String(defaultSubtext || ""),
          editor_preset: editorPreset && typeof editorPreset === "object" ? editorPreset : {},
          is_active: Boolean(isActive),
        },
        { onConflict: "slug" }
      )
      .select("*")
      .single();

    if (error) {
      throw createHttpError(error.message, 400);
    }

    await recordAuditLog({
      actorId: actor?.id || null,
      actorRole: actor?.role || null,
      entityType: "product_template",
      entityId: data.id,
      action: "PRODUCT_TEMPLATE_UPSERTED",
      metadata: { productId, slug: data.slug },
    });

    return data;
  }

  const tpl = {
    id: `tpl-${crypto.randomUUID().slice(0, 8)}`,
    product_id: productId,
    slug: String(slug).trim(),
    name: String(name).trim(),
    default_headline: String(defaultHeadline || ""),
    default_subtext: String(defaultSubtext || ""),
    editor_preset: editorPreset && typeof editorPreset === "object" ? editorPreset : {},
    is_active: Boolean(isActive),
  };

  product.templates = product.templates || [];
  const idx = product.templates.findIndex((t) => t.slug === tpl.slug);
  if (idx >= 0) {
    product.templates[idx] = { ...product.templates[idx], ...tpl };
  } else {
    product.templates.push(tpl);
  }

  await recordAuditLog({
    actorId: actor?.id || null,
    actorRole: actor?.role || null,
    entityType: "product_template",
    entityId: tpl.id,
    action: "PRODUCT_TEMPLATE_UPSERTED",
    metadata: { productId, slug: tpl.slug },
  });

  return tpl;
}
