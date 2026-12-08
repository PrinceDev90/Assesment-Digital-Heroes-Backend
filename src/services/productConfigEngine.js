import { z } from "zod";

/**
 * Zod Meta-Schema for `products.print_specification` JSONB.
 * Enforces mm units, 3mm bleed / 5mm safe margin defaults, and DPI/vector rules.
 */
export const printSpecificationMetaSchema = z
  .object({
    unit: z.literal("mm").default("mm"),
    bleedMm: z.number().min(0).max(25).default(3),
    safeMarginMm: z.number().min(0).max(25).default(5),
    dpi: z.number().int().min(72).max(2400).default(300),
    vectorPreferred: z.boolean().default(false),
    supportsCsvMerge: z.boolean().default(false),
    allowedUploadFormats: z
      .array(z.enum(["PDF", "SVG", "AI", "PNG", "CSV"]))
      .min(1)
      .default(["PDF", "SVG", "AI", "PNG"]),
    placeholderRules: z
      .object({
        shrinkToFit: z.boolean().default(true),
        trackingRangeEm: z.tuple([z.number(), z.number()]).optional(),
        minFontSizePt: z.number().positive().optional(),
        maxFontSizePt: z.number().positive().optional(),
        defaultFontSizePt: z.number().positive().optional(),
        zones: z
          .array(
            z.object({
              id: z.string().min(1),
              label: z.string().min(1),
              editable: z.boolean().default(true),
            })
          )
          .optional(),
      })
      .optional(),
  })
  .strict();

const selectOptionSchema = z.union([
  z.string().min(1),
  z.object({
    value: z.string().min(1),
    label: z.string().min(1),
  }),
]);

export const configFieldSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .regex(/^[a-zA-Z0-9_]+$/, "Field key must be alphanumeric/underscore."),
    label: z.string().min(1),
    type: z.enum(["number", "select", "text", "boolean", "range", "csv_upload"]),
    unit: z.string().optional(),
    required: z.boolean().default(false),
    default: z.union([z.string(), z.number(), z.boolean(), z.record(z.string(), z.any())]).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    step: z.number().positive().optional(),
    integer: z.boolean().optional(),
    minLength: z.number().int().min(0).optional(),
    maxLength: z.number().int().min(1).optional(),
    options: z.array(selectOptionSchema).optional(),
    acceptsFormats: z.array(z.string().min(1)).optional(),
  })
  .superRefine((field, ctx) => {
    if (
      (field.type === "number" || field.type === "range") &&
      field.min !== undefined &&
      field.max !== undefined &&
      field.min > field.max
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["min"],
        message: `Field '${field.key}' has min (${field.min}) > max (${field.max}).`,
      });
    }
    if (field.type === "select" && (!field.options || field.options.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["options"],
        message: `Select field '${field.key}' must define at least one option.`,
      });
    }
  });

export const configurationSchemaMetaSchema = z
  .object({
    version: z.number().int().min(1).default(1),
    fields: z.array(configFieldSchema).min(1),
    constraints: z
      .object({
        minQuantity: z.number().int().min(1).optional(),
        maxQuantity: z.number().int().min(1).optional(),
        numberRangeMatchQuantity: z
          .object({
            startField: z.string().min(1),
            endField: z.string().min(1),
            quantityField: z.string().min(1).default("quantity"),
          })
          .optional(),
        requireCsvWhenVariableData: z
          .object({
            toggleField: z.string().min(1),
            csvField: z.string().min(1),
          })
          .optional(),
        requireSquareDimensions: z
          .object({
            orientationField: z.string().min(1).default("orientation"),
            widthField: z.string().min(1).default("widthMm"),
            heightField: z.string().min(1).default("heightMm"),
          })
          .optional(),
      })
      .optional(),
  })
  .superRefine((schema, ctx) => {
    const seen = new Set();
    for (const field of schema.fields) {
      if (seen.has(field.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["fields"],
          message: `Duplicate field key '${field.key}' in configuration_schema.`,
        });
      }
      seen.add(field.key);
    }
  });

/**
 * Validate admin-submitted `configuration_schema` and `print_specification` JSONB payloads.
 */
export function validateProductSchemas({ configurationSchema, printSpecification }) {
  const parsedConfig = configurationSchemaMetaSchema.safeParse(configurationSchema);
  if (!parsedConfig.success) {
    return {
      valid: false,
      errors: parsedConfig.error.issues.map((issue) => ({
        field: `configuration_schema.${issue.path.join(".")}`,
        message: issue.message,
        code: issue.code,
      })),
    };
  }

  const parsedPrint = printSpecificationMetaSchema.safeParse(printSpecification || {});
  if (!parsedPrint.success) {
    return {
      valid: false,
      errors: parsedPrint.error.issues.map((issue) => ({
        field: `print_specification.${issue.path.join(".")}`,
        message: issue.message,
        code: issue.code,
      })),
    };
  }

  return {
    valid: true,
    configurationSchema: parsedConfig.data,
    printSpecification: parsedPrint.data,
    errors: [],
  };
}

function buildFieldZodSchema(field) {
  let schema;

  switch (field.type) {
    case "number": {
      let num = z.coerce.number({
        invalid_type_error: `${field.label} must be a valid number.`,
      });
      if (field.integer) num = num.int(`${field.label} must be a whole number.`);
      if (field.min !== undefined) {
        num = num.min(field.min, `${field.label} must be at least ${field.min}${field.unit ? ` ${field.unit}` : ""}.`);
      }
      if (field.max !== undefined) {
        num = num.max(field.max, `${field.label} must be at most ${field.max}${field.unit ? ` ${field.unit}` : ""}.`);
      }
      schema = num;
      break;
    }
    case "range": {
      schema = z.object({
        start: z.coerce.number().int(),
        end: z.coerce.number().int(),
      }).superRefine((val, ctx) => {
        if (val.start > val.end) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["start"],
            message: `${field.label} start (${val.start}) cannot exceed end (${val.end}).`,
          });
        }
        if (field.min !== undefined && val.start < field.min) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["start"],
            message: `${field.label} start must be at least ${field.min}.`,
          });
        }
        if (field.max !== undefined && val.end > field.max) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["end"],
            message: `${field.label} end must be at most ${field.max}.`,
          });
        }
      });
      break;
    }
    case "select": {
      const allowedValues = (field.options || []).map((opt) =>
        typeof opt === "string" ? opt : opt.value
      );
      schema = z.string().refine((v) => allowedValues.includes(v), {
        message: `${field.label} must be one of: ${allowedValues.join(", ")}.`,
      });
      break;
    }
    case "boolean": {
      schema = z.boolean({
        invalid_type_error: `${field.label} must be a boolean.`,
      });
      break;
    }
    case "csv_upload": {
      schema = z.union([
        z.string().min(1),
        z.object({
          csvImportId: z.string().min(1).optional(),
          fileName: z.string().min(1),
          rowCount: z.number().int().min(1).optional(),
        }),
      ]);
      break;
    }
    case "text":
    default: {
      let str = z.string({
        invalid_type_error: `${field.label} must be text.`,
      });
      if (field.minLength !== undefined) str = str.min(field.minLength);
      if (field.maxLength !== undefined) str = str.max(field.maxLength);
      schema = str;
      break;
    }
  }

  if (field.default !== undefined) {
    schema = schema.default(field.default);
  }
  if (!field.required) {
    schema = schema.optional();
  }
  return schema;
}

/**
 * Compile a runtime Zod validator from `product.configuration_schema`,
 * active `materials`, and active `options`, and validate `submittedConfig`.
 */
export function validateProductConfiguration(product, submittedConfig = {}) {
  const configSchema = product?.configuration_schema || product?.configurationSchema;
  if (!configSchema || !Array.isArray(configSchema.fields)) {
    return {
      valid: false,
      validatedConfig: null,
      errors: [
        {
          field: "configuration_schema",
          message: "Product is missing a valid configuration_schema.",
          code: "invalid_schema",
        },
      ],
    };
  }

  const shape = {};
  for (const field of configSchema.fields) {
    shape[field.key] = buildFieldZodSchema(field);
  }

  const activeMaterials = (product.materials || []).filter((m) => m.is_active !== false);
  if (activeMaterials.length > 0 && !shape.materialCode) {
    const allowedCodes = activeMaterials.map((m) => m.code || m.id);
    shape.materialCode = z
      .string()
      .refine((v) => allowedCodes.includes(v), {
        message: `Material must be one of: ${allowedCodes.join(", ")}.`,
      })
      .default(allowedCodes[0]);
  }

  const activeOptions = (product.options || []).filter((o) => o.is_active !== false);
  if (activeOptions.length > 0 && !shape.finishCode) {
    const allowedOptions = activeOptions.map((o) => o.code || o.id);
    shape.finishCode = z
      .string()
      .refine((v) => allowedOptions.includes(v), {
        message: `Finish/option must be one of: ${allowedOptions.join(", ")}.`,
      })
      .optional();
  }

  let runtimeSchema = z.object(shape).passthrough();

  const constraints = configSchema.constraints || {};
  runtimeSchema = runtimeSchema.superRefine((data, ctx) => {
    if (constraints.minQuantity !== undefined && data.quantity !== undefined) {
      if (data.quantity < constraints.minQuantity) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["quantity"],
          message: `Minimum quantity is ${constraints.minQuantity}.`,
        });
      }
    }
    if (constraints.maxQuantity !== undefined && data.quantity !== undefined) {
      if (data.quantity > constraints.maxQuantity) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["quantity"],
          message: `Maximum quantity is ${constraints.maxQuantity}.`,
        });
      }
    }

    if (constraints.numberRangeMatchQuantity) {
      const { startField, endField, quantityField = "quantity" } =
        constraints.numberRangeMatchQuantity;
      const startVal = data[startField];
      const endVal = data[endField];
      const qtyVal = data[quantityField];

      if (startVal !== undefined && endVal !== undefined) {
        if (startVal > endVal) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [startField],
            message: `${startField} (${startVal}) must be less than or equal to ${endField} (${endVal}).`,
          });
        } else if (qtyVal !== undefined && endVal - startVal + 1 !== qtyVal) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [quantityField],
            message: `Quantity (${qtyVal}) must match number range count (${endVal - startVal + 1}).`,
          });
        }
      }
    }

    if (constraints.requireCsvWhenVariableData) {
      const { toggleField, csvField } = constraints.requireCsvWhenVariableData;
      if (data[toggleField] === true && !data[csvField]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [csvField],
          message: `CSV upload (${csvField}) is required when ${toggleField} is enabled.`,
        });
      }
    }

    if (constraints.requireSquareDimensions) {
      const {
        orientationField = "orientation",
        widthField = "widthMm",
        heightField = "heightMm",
      } = constraints.requireSquareDimensions;
      if (
        data[orientationField] === "Square" &&
        data[widthField] !== undefined &&
        data[heightField] !== undefined &&
        data[widthField] !== data[heightField]
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [heightField],
          message: `Square orientation requires ${widthField} and ${heightField} to be equal.`,
        });
      }
    }
  });

  const parsed = runtimeSchema.safeParse(submittedConfig || {});
  if (!parsed.success) {
    return {
      valid: false,
      validatedConfig: null,
      errors: parsed.error.issues.map((issue) => ({
        field: issue.path.join(".") || "configuration",
        message: issue.message,
        code: issue.code,
      })),
    };
  }

  return {
    valid: true,
    validatedConfig: parsed.data,
    printSpecification:
      product.print_specification || product.printSpecification || printSpecificationMetaSchema.parse({}),
    errors: [],
  };
}

/**
 * Default/seed products across all 6 Digital Heroes divisions aligned with DECISIONS.md.
 */
export const DEFAULT_PRODUCTS_SEED = [
  {
    id: "prod-labels-vinyl",
    division_slug: "labels-stickers",
    slug: "custom-vinyl-labels",
    name: "Custom Die-Cut Vinyl Labels",
    description: "Weatherproof die-cut vinyl, roll labels & industrial decals.",
    is_active: true,
    print_specification: {
      unit: "mm",
      bleedMm: 3,
      safeMarginMm: 5,
      dpi: 300,
      vectorPreferred: false,
      supportsCsvMerge: true,
      allowedUploadFormats: ["PDF", "SVG", "AI", "PNG", "CSV"],
    },
    configuration_schema: {
      version: 1,
      fields: [
        { key: "widthMm", label: "Width", type: "number", unit: "mm", required: true, min: 20, max: 300, default: 90 },
        { key: "heightMm", label: "Height", type: "number", unit: "mm", required: true, min: 20, max: 300, default: 55 },
        {
          key: "orientation",
          label: "Orientation",
          type: "select",
          required: true,
          options: ["Landscape", "Portrait", "Square"],
          default: "Landscape",
        },
        { key: "quantity", label: "Quantity", type: "number", unit: "units", required: true, integer: true, min: 25, max: 50000, default: 100 },
        { key: "useCsvMerge", label: "Variable Data CSV", type: "boolean", required: false, default: false },
        { key: "csvUpload", label: "CSV File", type: "csv_upload", required: false, acceptsFormats: ["CSV"] },
      ],
      constraints: {
        minQuantity: 25,
        maxQuantity: 50000,
        requireSquareDimensions: { orientationField: "orientation", widthField: "widthMm", heightField: "heightMm" },
        requireCsvWhenVariableData: { toggleField: "useCsvMerge", csvField: "csvUpload" },
      },
    },
    materials: [
      { code: "matte-vinyl", name: "Matte Polymeric Vinyl", spec_note: "100µm outdoor waterproof", rate_multiplier: 1.0, is_active: true },
      { code: "gloss-pp", name: "Gloss Polypropylene", spec_note: "Tear-resistant roll stock", rate_multiplier: 1.12, is_active: true },
      { code: "brushed-silver", name: "Brushed Metallic PET", spec_note: "Industrial asset grade", rate_multiplier: 1.35, is_active: true },
    ],
    options: [
      { option_type: "finish", code: "kiss-cut", name: "Kiss-Cut Sheet", add_per_unit: 0.0, is_active: true },
      { option_type: "finish", code: "die-cut", name: "Individual Die-Cut", add_per_unit: 0.04, is_active: true },
      { option_type: "finish", code: "matte-lam", name: "UV Matte Laminate", add_per_unit: 0.06, is_active: true },
    ],
    templates: [
      { slug: "tpl-lbl-product", name: "Product Jar & Bottle Label", default_headline: "SINGLE ORIGIN", default_subtext: "250G NET WT", is_active: true },
      { slug: "tpl-lbl-asset", name: "Industrial Asset Tag", default_headline: "CALIBRATED 2026", default_subtext: "ASSET #0042", is_active: true },
    ],
  },
  {
    id: "prod-race-bibs",
    division_slug: "race-event-numbers",
    slug: "tyvek-race-bibs",
    name: "Tyvek Race & Event Numbers",
    description: "Tear-proof Tyvek bibs with automated CSV variable-data merge.",
    is_active: true,
    print_specification: {
      unit: "mm",
      bleedMm: 3,
      safeMarginMm: 5,
      dpi: 300,
      vectorPreferred: false,
      supportsCsvMerge: true,
      allowedUploadFormats: ["PDF", "SVG", "AI", "PNG", "CSV"],
    },
    configuration_schema: {
      version: 1,
      fields: [
        { key: "widthMm", label: "Width", type: "number", unit: "mm", required: true, min: 120, max: 300, default: 210 },
        { key: "heightMm", label: "Height", type: "number", unit: "mm", required: true, min: 100, max: 240, default: 148 },
        {
          key: "orientation",
          label: "Orientation",
          type: "select",
          required: true,
          options: ["Landscape", "Portrait"],
          default: "Landscape",
        },
        { key: "quantity", label: "Quantity", type: "number", unit: "bibs", required: true, integer: true, min: 10, max: 25000, default: 100 },
        { key: "startNumber", label: "Start Bib Number", type: "number", required: false, integer: true, min: 1 },
        { key: "endNumber", label: "End Bib Number", type: "number", required: false, integer: true, min: 1 },
        { key: "useCsvMerge", label: "Participant CSV Merge", type: "boolean", required: false, default: false },
        { key: "csvUpload", label: "Participant CSV", type: "csv_upload", required: false, acceptsFormats: ["CSV"] },
      ],
      constraints: {
        minQuantity: 10,
        maxQuantity: 25000,
        numberRangeMatchQuantity: { startField: "startNumber", endField: "endNumber", quantityField: "quantity" },
        requireCsvWhenVariableData: { toggleField: "useCsvMerge", csvField: "csvUpload" },
      },
    },
    materials: [
      { code: "tyvek-105", name: "Dupont Tyvek 105gsm", spec_note: "Tear-proof & sweat-resistant", rate_multiplier: 1.0, is_active: true },
      { code: "pretex-150", name: "Pretex Synthetic 150gsm", spec_note: "Heavy-duty alpine grade", rate_multiplier: 1.22, is_active: true },
    ],
    options: [
      { option_type: "finish", code: "corner-punch", name: "4-Corner Pin Punch", add_per_unit: 0.02, is_active: true },
      { option_type: "finish", code: "barcoded", name: "Timing Barcode + Punch", add_per_unit: 0.08, is_active: true },
    ],
    templates: [
      { slug: "tpl-rce-marathon", name: "Trail & Marathon Bib", default_headline: "PENNINE 50K", default_subtext: "RUNNER NAME", is_active: true },
    ],
  },
  {
    id: "prod-mtb-boards",
    division_slug: "mtb-boards",
    slug: "enduro-mtb-plates",
    name: "MTB Handlebar Number Plates",
    description: "Rigid handlebar number plates built for mud, rain & enduro trails.",
    is_active: true,
    print_specification: {
      unit: "mm",
      bleedMm: 3,
      safeMarginMm: 5,
      dpi: 300,
      vectorPreferred: false,
      supportsCsvMerge: true,
      allowedUploadFormats: ["PDF", "SVG", "AI", "PNG", "CSV"],
    },
    configuration_schema: {
      version: 1,
      fields: [
        { key: "widthMm", label: "Width", type: "number", unit: "mm", required: true, min: 150, max: 320, default: 200 },
        { key: "heightMm", label: "Height", type: "number", unit: "mm", required: true, min: 120, max: 260, default: 165 },
        {
          key: "orientation",
          label: "Orientation",
          type: "select",
          required: true,
          options: ["Landscape", "Portrait"],
          default: "Landscape",
        },
        { key: "quantity", label: "Quantity", type: "number", unit: "plates", required: true, integer: true, min: 10, max: 10000, default: 100 },
        { key: "startNumber", label: "Start Rider Number", type: "number", required: false, integer: true, min: 1 },
        { key: "endNumber", label: "End Rider Number", type: "number", required: false, integer: true, min: 1 },
      ],
      constraints: {
        minQuantity: 10,
        maxQuantity: 10000,
        numberRangeMatchQuantity: { startField: "startNumber", endField: "endNumber", quantityField: "quantity" },
      },
    },
    materials: [
      { code: "hdpe-08", name: "0.8mm Flexible HDPE", spec_note: "Impact-proof trail polymer", rate_multiplier: 1.0, is_active: true },
      { code: "polyprop-12", name: "1.2mm Rigid Polypropylene", spec_note: "DH race-spec stiffness", rate_multiplier: 1.25, is_active: true },
    ],
    options: [
      { option_type: "finish", code: "zip-slots", name: "Cable-Tie Slots", add_per_unit: 0.05, is_active: true },
      { option_type: "finish", code: "mud-coat", name: "Anti-Mud Gloss + Slots", add_per_unit: 0.12, is_active: true },
    ],
    templates: [
      { slug: "tpl-mtb-enduro", name: "Enduro Handlebar Plate", default_headline: "GRAVITY SERIES", default_subtext: "RIDER #101", is_active: true },
    ],
  },
  {
    id: "prod-stamps",
    division_slug: "stamps",
    slug: "custom-rubber-stamps",
    name: "Precision Laser-Engraved Stamps",
    description: "600 DPI crisp micro-text stamps for packaging, inspection marks, and studio branding.",
    is_active: true,
    print_specification: {
      unit: "mm",
      bleedMm: 3,
      safeMarginMm: 5,
      dpi: 600,
      vectorPreferred: true,
      supportsCsvMerge: false,
      allowedUploadFormats: ["PDF", "SVG", "AI", "PNG"],
    },
    configuration_schema: {
      version: 1,
      fields: [
        { key: "widthMm", label: "Width", type: "number", unit: "mm", required: true, min: 15, max: 120, default: 58 },
        { key: "heightMm", label: "Height", type: "number", unit: "mm", required: true, min: 15, max: 90, default: 22 },
        {
          key: "orientation",
          label: "Orientation",
          type: "select",
          required: true,
          options: ["Landscape", "Square"],
          default: "Landscape",
        },
        { key: "quantity", label: "Quantity", type: "number", unit: "stamps", required: true, integer: true, min: 1, max: 1000, default: 5 },
      ],
      constraints: {
        minQuantity: 1,
        maxQuantity: 1000,
        requireSquareDimensions: { orientationField: "orientation", widthField: "widthMm", heightField: "heightMm" },
      },
    },
    materials: [
      { code: "self-inking", name: "Self-Inking ABS Housing", spec_note: "5,000+ crisp impressions", rate_multiplier: 1.0, is_active: true },
      { code: "beech-wood", name: "CNC Beechwood Rocker", spec_note: "Traditional studio mount", rate_multiplier: 1.18, is_active: true },
    ],
    options: [
      { option_type: "finish", code: "black-pad", name: "Archival Black Ink", add_per_unit: 0.0, is_active: true },
      { option_type: "finish", code: "red-pad", name: "Inspection Red Ink", add_per_unit: 0.35, is_active: true },
    ],
    templates: [
      { slug: "tpl-stm-qc", name: "QA Inspection Mark", default_headline: "PASSED QC", default_subtext: "BATCH #____", is_active: true },
    ],
  },
  {
    id: "prod-trophies",
    division_slug: "trophies",
    slug: "custom-award-trophies",
    name: "Custom Engraved Trophies & Plaques",
    description: "Custom-cut acrylic, anodized aluminium & walnut award plaques.",
    is_active: true,
    print_specification: {
      unit: "mm",
      bleedMm: 3,
      safeMarginMm: 5,
      dpi: 300,
      vectorPreferred: true,
      supportsCsvMerge: true,
      allowedUploadFormats: ["PDF", "SVG", "AI", "PNG", "CSV"],
    },
    configuration_schema: {
      version: 1,
      fields: [
        { key: "widthMm", label: "Width", type: "number", unit: "mm", required: true, min: 60, max: 280, default: 140 },
        { key: "heightMm", label: "Height", type: "number", unit: "mm", required: true, min: 80, max: 350, default: 200 },
        {
          key: "orientation",
          label: "Orientation",
          type: "select",
          required: true,
          options: ["Portrait", "Landscape"],
          default: "Portrait",
        },
        { key: "quantity", label: "Quantity", type: "number", unit: "trophies", required: true, integer: true, min: 1, max: 500, default: 10 },
      ],
      constraints: {
        minQuantity: 1,
        maxQuantity: 500,
      },
    },
    materials: [
      { code: "acrylic-10", name: "10mm Cast Clear Acrylic", spec_note: "Flame-polished edges", rate_multiplier: 1.0, is_active: true },
      { code: "walnut-alu", name: "Walnut + Brushed Brass", spec_note: "Oiled hardwood base", rate_multiplier: 1.45, is_active: true },
    ],
    options: [
      { option_type: "finish", code: "uv-print", name: "Full-Color UV Print", add_per_unit: 0.6, is_active: true },
      { option_type: "finish", code: "deep-engrave", name: "Deep Laser Engrave + Fill", add_per_unit: 0.95, is_active: true },
    ],
    templates: [
      { slug: "tpl-trp-podium", name: "Podium Winner Plaque", default_headline: "1ST PLACE", default_subtext: "ELITE CATEGORY", is_active: true },
    ],
  },
  {
    id: "prod-laser-cut",
    division_slug: "laser-cut-work",
    slug: "laser-cut-panels",
    name: "Precision Laser-Cut Panels & Signage",
    description: "Precision vector-cut birch ply, acrylic signage & stencils.",
    is_active: true,
    print_specification: {
      unit: "mm",
      bleedMm: 3,
      safeMarginMm: 5,
      dpi: 600,
      vectorPreferred: true,
      supportsCsvMerge: false,
      allowedUploadFormats: ["PDF", "SVG", "AI", "PNG"],
    },
    configuration_schema: {
      version: 1,
      fields: [
        { key: "widthMm", label: "Width", type: "number", unit: "mm", required: true, min: 30, max: 600, default: 250 },
        { key: "heightMm", label: "Height", type: "number", unit: "mm", required: true, min: 30, max: 400, default: 150 },
        { key: "thicknessMm", label: "Thickness", type: "select", unit: "mm", required: true, options: ["0.5", "3", "5", "6"], default: "6" },
        {
          key: "orientation",
          label: "Orientation",
          type: "select",
          required: true,
          options: ["Landscape", "Portrait", "Square"],
          default: "Landscape",
        },
        { key: "quantity", label: "Quantity", type: "number", unit: "panels", required: true, integer: true, min: 1, max: 2000, default: 25 },
      ],
      constraints: {
        minQuantity: 1,
        maxQuantity: 2000,
        requireSquareDimensions: { orientationField: "orientation", widthField: "widthMm", heightField: "heightMm" },
      },
    },
    materials: [
      { code: "birch-6", name: "6mm Baltic Birch Ply", spec_note: "Laser-grade B/BB ply", rate_multiplier: 1.0, is_active: true },
      { code: "matte-acrylic-5", name: "5mm Matte Black Acrylic", spec_note: "Non-glare architectural", rate_multiplier: 1.32, is_active: true },
      { code: "mylar-stencil", name: "0.5mm Mylar Stencil Film", spec_note: "Solvent-resistant reusable", rate_multiplier: 0.88, is_active: true },
    ],
    options: [
      { option_type: "finish", code: "raw-cut", name: "Clean Vector Cut", add_per_unit: 0.0, is_active: true },
      { option_type: "finish", code: "chamfer-oil", name: "Sanded + Matte Seal", add_per_unit: 0.75, is_active: true },
    ],
    templates: [
      { slug: "tpl-lsr-sign", name: "Workshop Wayfinding Sign", default_headline: "CHECKPOINT 04", default_subtext: "TIMING & TECH", is_active: true },
    ],
  },
];
