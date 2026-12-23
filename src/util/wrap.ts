/**
 * A copy of {@link target} whose async methods named in {@link keys} turn what they throw into {@link wrapError}
 *
 * Used at the boundary to an adapter implemented outside of Mogomogo (a provider),
 * so that the caller always gets an error of Mogomogo which tells which method failed.
 * Other properties are read from {@link target} as they are.
 */
export const wrapAsyncMethods = <T extends object, K extends keyof T & string>(
	target: T,
	keys: readonly K[],
	wrapError: (key: K, thrown: unknown) => Error,
): T => {
	const wrapped = Object.create(target) as T;
	for (const key of keys) {
		// Optional methods which are not implemented stay `undefined`
		if (typeof target[key] !== "function") continue;
		Object.defineProperty(wrapped, key, {
			value: async (...args: unknown[]) => {
				try {
					// Looked up on each call, so that a method replaced later is used
					const method = target[key] as (...args: unknown[]) => Promise<unknown>;
					return await method.apply(target, args);
				} catch (thrown) {
					throw wrapError(key, thrown);
				}
			},
		});
	}
	return wrapped;
};

/** The message of whatever was thrown */
export const messageOf = (thrown: unknown): string =>
	thrown instanceof Error ? thrown.message : String(thrown);
