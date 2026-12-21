export function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function parseJsonObject(
	value: unknown,
): Record<string, unknown> | undefined {
	if (typeof value !== "string" || value.length === 0) return undefined;

	try {
		const parsed = JSON.parse(value) as unknown;
		return asRecord(parsed) ?? undefined;
	} catch {
		return undefined;
	}
}

export function parseJsonField<T>(value: unknown, fallback: T): T {
	if (typeof value !== "string" || value.length === 0) return fallback;
	try {
		return JSON.parse(value) as T;
	} catch {
		return fallback;
	}
}
