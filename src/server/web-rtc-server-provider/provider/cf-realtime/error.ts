import type { WebRtcServerOperation } from "../../interface.ts";

import { isWebRtcServerProviderError, WebRtcServerProviderError } from "../../interface.ts";
import { isCfRealtimeApiError } from "./api-client/common.ts";

/** What {@link CfRealtimeWebRtcServerProviderError} tells about the failure */
export interface CfRealtimeErrorDetails {
	/** The HTTP status of the error response, if the API responded with one */
	status?: number | undefined;
	/** `errorCode` in the response body (of the session or one of its tracks), if the API responded `200 OK` with an error */
	errorCode?: string | undefined;
	/** `errorDescription` in the response body */
	errorDescription?: string | undefined;
}

/**
 * Cloudflare Realtime failed. {@link CfRealtimeWebRtcServerProviderError.details} tells how:
 *
 * - The API could not be reached, or responded with an error status: `status` (and the {@link CfRealtimeApiError} in `cause`)
 * - The API responded `200 OK` with an error in its body: `errorCode` and `errorDescription`
 */
export class CfRealtimeWebRtcServerProviderError extends WebRtcServerProviderError<CfRealtimeErrorDetails> {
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
			if (isCfRealtimeWebRtcServerProviderError(thrown)) throw thrown;
			throw new CfRealtimeWebRtcServerProviderError(
				`Cloudflare Realtime failed in ${operation}: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
				{
					operation,
					cause: thrown,
					details: { status: isCfRealtimeApiError(thrown) ? thrown.status : undefined },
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
			{
				operation,
				details: { errorCode: error.errorCode, errorDescription: error.errorDescription },
			},
		);
	}

	constructor(
		message?: string,
		options?: ConstructorParameters<typeof WebRtcServerProviderError<CfRealtimeErrorDetails>>[1],
	) {
		super(message, options);
		this.name = "CfRealtimeWebRtcServerProviderError";
	}
}

/** Whether {@link thrown} is a {@link CfRealtimeWebRtcServerProviderError} */
export const isCfRealtimeWebRtcServerProviderError = (
	thrown: unknown,
): thrown is CfRealtimeWebRtcServerProviderError =>
	isWebRtcServerProviderError(thrown) && thrown.name === "CfRealtimeWebRtcServerProviderError";
