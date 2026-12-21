import { WebRtcServerProviderError } from "../../interface.ts";

export class CfRealtimeWebRtcServerProviderError extends WebRtcServerProviderError {
	/**
	 * @throws {@link CfRealtimeApiError} Always
	 */
	static #rethrowWithWrapping = (thrown: unknown): never => {
		throw thrown instanceof CfRealtimeWebRtcServerProviderError
			? thrown
			: thrown instanceof Error
				? new CfRealtimeWebRtcServerProviderError(thrown.message, { cause: thrown })
				: new CfRealtimeWebRtcServerProviderError("Thrown unknown object", { cause: thrown });
	};

	/**
	 * @throws {@link CfRealtimeWebRtcServerProviderError} When the given {@link process} function throws any objetct
	 */
	static wrapThrown<R>(process: () => R): R;
	static wrapThrown<R>(process: () => Promise<R>): Promise<R>;
	static wrapThrown<R>(process: () => R | Promise<R>): R | Promise<R> {
		try {
			const return_ = process();
			return return_ instanceof Promise
				? return_.catch(CfRealtimeWebRtcServerProviderError.#rethrowWithWrapping)
				: return_;
		} catch (thrown) {
			return CfRealtimeWebRtcServerProviderError.#rethrowWithWrapping(thrown);
		}
	}

	/**
	 * Cloudflare Realtime API may respond with `200 OK` while reporting errors in the body
	 * @throws {@link CfRealtimeWebRtcServerProviderError} When the response body (or any of its tracks) has `errorCode`
	 */
	static throwIfErrorResponse(response: {
		errorCode?: string;
		errorDescription?: string;
		tracks?: readonly { errorCode?: string; errorDescription?: string }[];
	}): void {
		if (response.errorCode !== undefined) {
			throw new CfRealtimeWebRtcServerProviderError(
				`Cloudflare Realtime API error: ${response.errorCode} (${response.errorDescription ?? "no description"})`,
			);
		}
		const trackError = response.tracks?.find(({ errorCode }) => errorCode !== undefined);
		if (trackError) {
			throw new CfRealtimeWebRtcServerProviderError(
				`Cloudflare Realtime API track error: ${trackError.errorCode} (${trackError.errorDescription ?? "no description"})`,
			);
		}
	}

	constructor(message?: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "CfRealtimeWebRtcServerProviderError";
	}
}
