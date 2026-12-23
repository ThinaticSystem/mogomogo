import type { WebRtcServerOperation } from "../../interface.ts";

import { WebRtcServerProviderError } from "../../interface.ts";
import { CfRealtimeApiError } from "./api-client/common.ts";

/**
 * Cloudflare Realtime failed
 *
 * - The API could not be reached, or responded with an error status: {@link status} (and the {@link CfRealtimeApiError} in `cause`)
 * - The API responded `200 OK` with an error in its body: {@link errorCode} and {@link errorDescription}
 */
export class CfRealtimeWebRtcServerProviderError extends WebRtcServerProviderError {
	/** The HTTP status of the error response, if the API responded */
	readonly status: number | undefined;
	/** `errorCode` in the response body (of the session or one of its tracks) */
	readonly errorCode: string | undefined;
	/** `errorDescription` in the response body */
	readonly errorDescription: string | undefined;

	/**
	 * Run {@link process}, wrapping whatever it throws in {@link CfRealtimeWebRtcServerProviderError}
	 * @throws {@link CfRealtimeWebRtcServerProviderError}
	 */
	static async wrapThrown<R>(
		operation: WebRtcServerOperation,
		process: () => Promise<R>,
	): Promise<R> {
		try {
			return await process();
		} catch (thrown) {
			if (thrown instanceof CfRealtimeWebRtcServerProviderError) throw thrown;
			throw new CfRealtimeWebRtcServerProviderError(
				`Cloudflare Realtime failed in ${operation}: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
				{
					operation,
					cause: thrown,
					status: thrown instanceof CfRealtimeApiError ? thrown.status : undefined,
				},
			);
		}
	}

	/**
	 * Cloudflare Realtime API may respond with `200 OK` while reporting errors in the body
	 * @throws {@link CfRealtimeWebRtcServerProviderError} When the response body (or any of its tracks) has `errorCode`
	 */
	static throwIfErrorResponse(
		operation: WebRtcServerOperation,
		response: {
			errorCode?: string;
			errorDescription?: string;
			tracks?: readonly { errorCode?: string; errorDescription?: string }[];
		},
	): void {
		const error =
			response.errorCode !== undefined
				? response
				: response.tracks?.find(({ errorCode }) => errorCode !== undefined);
		if (error?.errorCode === undefined) return;
		throw new CfRealtimeWebRtcServerProviderError(
			`Cloudflare Realtime responded an error in ${operation}: ${error.errorCode} (${error.errorDescription ?? "no description"})`,
			{ operation, errorCode: error.errorCode, errorDescription: error.errorDescription },
		);
	}

	constructor(
		message?: string,
		{
			status,
			errorCode,
			errorDescription,
			...options
		}: ConstructorParameters<typeof WebRtcServerProviderError>[1] & {
			status?: number | undefined;
			errorCode?: string | undefined;
			errorDescription?: string | undefined;
		} = {},
	) {
		super(message, options);
		this.name = "CfRealtimeWebRtcServerProviderError";
		this.status = status;
		this.errorCode = errorCode;
		this.errorDescription = errorDescription;
	}
}
