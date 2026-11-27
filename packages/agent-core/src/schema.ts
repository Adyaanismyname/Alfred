import { Ajv, type ValidateFunction } from 'ajv';

/**
 * Deterministic JSON Schema validation of tool arguments and tool outputs. The model's output is never
 * trusted to be well-formed: arguments are checked before execution and results before they are used as evidence.
 * Error strings name the path and the rule only; they never echo the offending value (it may be secret or huge).
 */
export class SchemaValidator {
  private readonly ajv = new Ajv({ allErrors: true, strict: false, allowUnionTypes: true });
  private readonly cache = new WeakMap<object, ValidateFunction>();

  validate(schema: Record<string, unknown> | undefined, data: unknown): string[] {
    if (!schema) return [];
    let fn = this.cache.get(schema);
    if (!fn) {
      try {
        fn = this.ajv.compile(schema);
      } catch {
        return []; // a schema we cannot compile must not make every call fail; the server still validates
      }
      this.cache.set(schema, fn);
    }
    if (fn(data)) return [];
    return (fn.errors ?? []).slice(0, 8).map((e) => {
      const where = e.instancePath || '(root)';
      const extra =
        e.keyword === 'additionalProperties'
          ? ` "${String((e.params as { additionalProperty?: string }).additionalProperty)}"`
          : '';
      const allowed =
        e.keyword === 'enum'
          ? ` (allowed: ${JSON.stringify((e.params as { allowedValues?: unknown[] }).allowedValues).slice(0, 120)})`
          : '';
      return `${where} ${e.message ?? 'is invalid'}${extra}${allowed}`;
    });
  }
}
