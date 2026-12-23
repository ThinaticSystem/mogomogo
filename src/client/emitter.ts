type Listener = (...args: never[]) => void;

/** A tiny typed event emitter */
export class Emitter<TEvents extends Record<string, unknown[]>> {
	readonly #listeners = new Map<keyof TEvents, Set<Listener>>();

	/** Subscribe to an event. Returns a function to unsubscribe. */
	on<K extends keyof TEvents>(event: K, listener: (...args: TEvents[K]) => void): () => void {
		const listeners = this.#listeners.get(event) ?? new Set();
		listeners.add(listener as unknown as Listener);
		this.#listeners.set(event, listeners);
		return () => {
			listeners.delete(listener as unknown as Listener);
		};
	}

	/**
	 * Call the listeners. A listener which throws does not stop the others nor the caller:
	 * the error is rethrown asynchronously (reported as uncaught), as `EventTarget` does.
	 */
	protected emit<K extends keyof TEvents>(event: K, ...args: TEvents[K]): void {
		for (const listener of [...(this.#listeners.get(event) ?? [])]) {
			try {
				(listener as unknown as (...args: TEvents[K]) => void)(...args);
			} catch (error) {
				queueMicrotask(() => {
					throw error;
				});
			}
		}
	}

	protected removeAllListeners(): void {
		this.#listeners.clear();
	}
}
