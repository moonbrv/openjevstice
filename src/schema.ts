/**
 * A JSON Schema implementation of the `SchemaBuilder` seam the tool catalog is written against.
 *
 * OMP injected `pi.zod`; OpenCode V2 accepts plain JSON Schema for a tool's `input`, so the same
 * catalog in `guidance.ts` builds JSON Schema here without a schema dependency.
 */
import type { SchemaBuilder, SchemaLike } from "./controller.js";

type Json = Record<string, unknown>;

/** A schema node that remembers whether its parent object should list it as required. */
interface JsonNode extends SchemaLike {
	readonly schema: Json;
	readonly isOptional: boolean;
}

const node = (schema: Json, isOptional = false): JsonNode => ({
	schema,
	isOptional,
	optional: () => node(schema, true),
});

/** The JSON Schema behind a node built by `jsonSchemaBuilder`. */
export const toJsonSchema = (value: unknown): Json => (value as JsonNode).schema;

export const jsonSchemaBuilder = (): SchemaBuilder => ({
	object: shape => {
		const entries = Object.entries(shape) as [string, JsonNode][];
		const required = entries.filter(([, child]) => !child.isOptional).map(([key]) => key);
		return node({
			type: "object",
			properties: Object.fromEntries(entries.map(([key, child]) => [key, child.schema])),
			...(required.length === 0 ? {} : { required }),
		});
	},
	array: element => node({ type: "array", items: (element as JsonNode).schema }),
	string: () => node({ type: "string" }),
	number: () => node({ type: "number" }),
	unknown: () => node({}),
	enum: values => node({ type: "string", enum: [...values] }),
});
