/**
 * A copy of {@link target} to run something between two calls of its methods,
 * e.g. what another process does between two commands sent to the storage
 *
 * @param omit Methods which the copy does not have at all
 */
export const createInterleaved = <TTarget extends object>(
	target: TTarget,
	{ omit = [] }: { omit?: readonly (keyof TTarget)[] } = {},
) => {
	let armed: { calls: number; run: () => Promise<unknown> } | null = null;
	const proxy = new Proxy(target, {
		get: (object, name) => {
			const value = Reflect.get(object, name) as unknown;
			if (omit.includes(name as keyof TTarget)) return undefined;
			if (typeof value !== "function") return value;
			return async (...args: unknown[]) => {
				if (armed && armed.calls-- === 0) {
					const { run } = armed;
					armed = null;
					await run();
				}
				return value.apply(object, args) as unknown;
			};
		},
	});
	return {
		proxy,
		/** Run {@link run} just before the call after the next {@link calls} ones */
		arm: (calls: number, run: () => Promise<unknown>) => {
			armed = { calls, run };
		},
		/** @returns Whether it was still waiting, as fewer calls than that were made */
		disarm: () => {
			const waiting = armed !== null;
			armed = null;
			return waiting;
		},
	};
};
