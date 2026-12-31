/**
 * Strict tool schemas, for providers that constrain tool arguments to a schema.
 *
 * NOTE: The SDK's `transformJSONSchema` does the same job but demotes `enum` and
 * `const` to description text, which strict mode then stops enforcing
 * (anthropics/anthropic-sdk-typescript#1116). Switch to it once it keeps them.
 */

type JsonSchema = Record<string, unknown>;

const STRICT_STRING_FORMATS = new Set([
  'date-time',
  'time',
  'date',
  'duration',
  'email',
  'hostname',
  'uri',
  'ipv4',
  'ipv6',
  'uuid',
]);

function isJsonSchema(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The bounds zod's `.int()` adds to every integer; they constrain nothing. */
function isSafeIntegerBound(key: string, value: unknown): boolean {
  return (
    (key === 'maximum' && value === Number.MAX_SAFE_INTEGER) ||
    (key === 'minimum' && value === Number.MIN_SAFE_INTEGER)
  );
}

interface StrictSchemaOptions {
  /**
   * List every property in `required`, making the optional ones nullable.
   * OpenAI's strict mode accepts nothing else; {@link stripOptionalNulls}
   * turns the nulls back into absent keys.
   */
  allRequired?: boolean;
}

function nullable(node: JsonSchema): JsonSchema {
  if (Array.isArray(node.anyOf)) {
    return { ...node, anyOf: [...node.anyOf, { type: 'null' }] };
  }
  const { description, ...rest } = node;
  return {
    anyOf: [rest, { type: 'null' }],
    ...(description !== undefined && { description }),
  };
}

function toStrictNode(
  schema: JsonSchema,
  path: string,
  options: StrictSchemaOptions,
): JsonSchema {
  const rest: JsonSchema = { ...schema };
  const take = (key: string): unknown => {
    const value = rest[key];
    delete rest[key];
    return value;
  };
  delete rest.$schema;
  const strict: JsonSchema = {};

  const defs = take('$defs');
  if (isJsonSchema(defs)) {
    strict.$defs = Object.fromEntries(
      Object.entries(defs).map(([name, def]) => [
        name,
        toStrictNode(def as JsonSchema, `${path}.$defs.${name}`, options),
      ]),
    );
  }
  const ref = take('$ref');
  if (ref !== undefined) {
    strict.$ref = ref;
    return strict;
  }

  const type = take('type');
  const anyOf = take('anyOf');
  const oneOf = take('oneOf');
  const allOf = take('allOf');
  const enumValues = take('enum');
  const constValue = take('const');
  const branches = anyOf ?? oneOf;
  if (Array.isArray(branches)) {
    strict.anyOf = branches.map((branch, index) =>
      toStrictNode(branch as JsonSchema, `${path}.anyOf[${index}]`, options),
    );
  } else if (Array.isArray(allOf)) {
    strict.allOf = allOf.map((part, index) =>
      toStrictNode(part as JsonSchema, `${path}.allOf[${index}]`, options),
    );
  } else if (type !== undefined) {
    strict.type = type;
  } else if (enumValues === undefined && constValue === undefined) {
    throw new Error(`Strict tool schema has no type at ${path}`);
  }
  if (enumValues !== undefined) strict.enum = enumValues;
  if (constValue !== undefined) strict.const = constValue;
  for (const key of ['description', 'title', 'default']) {
    const value = take(key);
    if (value !== undefined) strict[key] = value;
  }

  if (type === 'object') {
    const properties = take('properties');
    const fields = isJsonSchema(properties) ? properties : {};
    const additional = take('additionalProperties');
    // Strict mode compiles only closed objects; closing an open one would
    // silently accept nothing but `{}`.
    if (
      additional !== false &&
      (additional !== undefined || Object.keys(fields).length === 0)
    ) {
      throw new Error(`Strict tool schema has an open object at ${path}`);
    }
    const required = take('required');
    const requiredNames = new Set(Array.isArray(required) ? required : []);
    strict.properties = Object.fromEntries(
      Object.entries(fields).map(([name, field]) => {
        const node = toStrictNode(
          field as JsonSchema,
          `${path}.${name}`,
          options,
        );
        return [
          name,
          options.allRequired && !requiredNames.has(name)
            ? nullable(node)
            : node,
        ];
      }),
    );
    strict.additionalProperties = false;
    if (options.allRequired) {
      strict.required = Object.keys(fields);
    } else if (required !== undefined) {
      strict.required = required;
    }
  } else if (type === 'string') {
    const format = take('format');
    if (typeof format === 'string' && STRICT_STRING_FORMATS.has(format)) {
      strict.format = format;
    } else if (format !== undefined) {
      rest.format = format;
    }
  } else if (type === 'array') {
    const items = take('items');
    if (isJsonSchema(items))
      strict.items = toStrictNode(items, `${path}[]`, options);
    const minItems = take('minItems');
    if (minItems === 0 || minItems === 1) {
      strict.minItems = minItems;
    } else if (minItems !== undefined) {
      rest.minItems = minItems;
    }
  }

  const unenforced = Object.entries(rest).filter(
    ([key, value]) => !isSafeIntegerBound(key, value),
  );
  if (unenforced.length > 0) {
    const note = `{${unenforced.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(', ')}}`;
    strict.description =
      typeof strict.description === 'string'
        ? `${strict.description}\n\n${note}`
        : note;
  }
  return strict;
}

/**
 * Rewrites a tool's JSON Schema into the subset strict tool use compiles.
 * Keywords the grammar cannot enforce move into the node's description; the
 * router's zod parse still enforces them.
 *
 * @throws for an open object (a record or catchall) or an untyped node
 *   (`z.unknown()`, `z.never()`).
 */
export function toStrictInputSchema(
  schema: JsonSchema,
  toolName: string,
  options: StrictSchemaOptions = {},
): JsonSchema {
  return toStrictNode(schema, toolName, options);
}

function resolveRef(node: JsonSchema, root: JsonSchema): JsonSchema {
  const ref = node.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/$defs/')) return node;
  const defs = root.$defs;
  const target = isJsonSchema(defs) ? defs[ref.slice('#/$defs/'.length)] : null;
  return isJsonSchema(target) ? target : node;
}

function schemaList(value: unknown): JsonSchema[] {
  return Array.isArray(value) ? value.filter(isJsonSchema) : [];
}

/** The object branch whose fixed values and property names `value` fits. */
function matchingObjectBranch(
  value: Record<string, unknown>,
  branches: JsonSchema[],
  root: JsonSchema,
): JsonSchema | undefined {
  return branches
    .map((branch) => resolveRef(branch, root))
    .find((branch) => {
      if (!isJsonSchema(branch.properties)) return false;
      const properties = branch.properties;
      return Object.entries(value).every(([key, field]) => {
        const fieldSchema = properties[key];
        if (!isJsonSchema(fieldSchema)) return false;
        if ('const' in fieldSchema) return fieldSchema.const === field;
        const values = fieldSchema.enum;
        return !Array.isArray(values) || values.includes(field);
      });
    });
}

/** Keys that leave a schema accepting any value, `null` included. */
const ANNOTATION_KEYS = new Set([
  'description',
  'title',
  'default',
  'examples',
]);

function acceptsNull(node: JsonSchema, root: JsonSchema): boolean {
  const schema = resolveRef(node, root);
  const { type } = schema;
  if (type === 'null' || (Array.isArray(type) && type.includes('null'))) {
    return true;
  }
  if ('const' in schema) return schema.const === null;
  if (Array.isArray(schema.enum)) return schema.enum.includes(null);
  const branches = schemaList(schema.anyOf ?? schema.oneOf);
  if (branches.length > 0) {
    return branches.some((branch) => acceptsNull(branch, root));
  }
  const parts = schemaList(schema.allOf);
  if (parts.length > 0) return parts.every((part) => acceptsNull(part, root));
  return Object.keys(schema).every((key) => ANNOTATION_KEYS.has(key));
}

function stripNode(
  value: unknown,
  node: JsonSchema,
  root: JsonSchema,
): unknown {
  const schema = resolveRef(node, root);
  const branches = schemaList(schema.anyOf ?? schema.oneOf);
  if (branches.length > 0) {
    // Only an object can carry nulls to strip, and only the branch it is an
    // instance of says which of its nulls are optional. No match: keep it as sent.
    if (!isJsonSchema(value)) return value;
    const branch = matchingObjectBranch(value, branches, root);
    return branch ? stripNode(value, branch, root) : value;
  }
  const parts = schemaList(schema.allOf).map((part) => resolveRef(part, root));
  if (parts.length > 0) {
    return stripNode(
      value,
      {
        properties: Object.assign(
          {},
          ...parts.map((part) => part.properties ?? {}),
        ),
        required: parts.flatMap((part) =>
          Array.isArray(part.required) ? part.required : [],
        ),
      },
      root,
    );
  }
  if (Array.isArray(value)) {
    const items = schema.items;
    return isJsonSchema(items)
      ? value.map((item) => stripNode(item, items, root))
      : value;
  }
  if (!isJsonSchema(value)) return value;
  const properties = isJsonSchema(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required) ? schema.required : [],
  );
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    const fieldSchema = properties[key];
    // A null the original schema accepts is an answer, not a stand-in for absence.
    if (
      field === null &&
      !required.has(key) &&
      isJsonSchema(fieldSchema) &&
      !acceptsNull(fieldSchema, root)
    ) {
      continue;
    }
    result[key] = isJsonSchema(fieldSchema)
      ? stripNode(field, fieldSchema, root)
      : field;
  }
  return result;
}

/**
 * Drops the `null` a model sends for an optional property under
 * `allRequired`, so the router's zod parse sees the key as absent. `schema` is
 * the tool's original schema, the one that says which properties are optional.
 */
export function stripOptionalNulls(
  args: Record<string, unknown>,
  schema: JsonSchema,
): Record<string, unknown> {
  return stripNode(args, schema, schema) as Record<string, unknown>;
}
