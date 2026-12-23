import type { SessionDescription, SessionDescriptionSdp } from "../types.ts";

import { hasMogomogoErrorCode, MogomogoError } from "../../error.ts";
import { ERROR_DETAILS } from "../error-details.ts";

/**
 * Adapter to a WebRTC server (an SFU)
 *
 * Implement this interface to use a WebRTC server other than the bundled ones.
 */
export interface WebRtcServerProvider<TErrorDetails = unknown> {
	/**
	 * Type only, never set: the type of {@link WebRtcServerProviderError.details} this provider throws.
	 * See {@link ERROR_DETAILS}.
	 */
	readonly [ERROR_DETAILS]?: TErrorDetails | undefined;

	createSession: () => Promise<{
		sessionId: string;
	}>;

	createTrack: {
		/** Push local tracks of the browser to the WebRTC server */
		(opts: {
			kind: "send";
			sessionId: string;
			sessionDescription: SessionDescriptionSdp;
			tracks: readonly {
				trackName: string;
				mid: string;
			}[];
		}): Promise<{
			sessionDescription: SessionDescription;
		}>;

		/** Pull remote tracks published on another session */
		(opts: {
			kind: "receive";
			sessionId: string;
			tracks: readonly {
				sessionId: string;
				trackName: string;
			}[];
		}): Promise<
			{
				tracks: {
					mid: string;
				}[];
			} & (
				| {
						requiresImmediateRenegotiation: false;
				  }
				| {
						requiresImmediateRenegotiation: true;
						sessionDescription: SessionDescription;
				  }
			)
		>;
	};

	renegotiateSession: (opts: {
		sessionId: string;
		sessionDescription: SessionDescriptionSdp;
	}) => Promise<void>;

	/**
	 * Close tracks
	 *
	 * When {@link opts.sessionDescription} is omitted, the tracks are closed without WebRTC renegotiation
	 * (e.g. the browser has already gone away).
	 */
	closeTrack: (opts: {
		kind: "send" | "receive";
		sessionId: string;
		sessionDescription?: SessionDescriptionSdp | undefined;
		tracks: readonly {
			mid: string;
		}[];
	}) => Promise<void>;
}

/** A method of {@link WebRtcServerProvider} */
export type WebRtcServerOperation = Exclude<keyof WebRtcServerProvider, symbol>;

export { ERROR_DETAILS };

/**
 * The WebRTC server (e.g. Cloudflare Realtime) failed: unreachable, an error response, a wrong credential, a quota, ...
 *
 * Mogomogo wraps whatever a {@link WebRtcServerProvider} throws in this, with the original error as `cause`.
 * Providers may throw a subclass with more details (e.g. `CfRealtimeWebRtcServerProviderError`).
 */
export class WebRtcServerProviderError<TDetails = unknown> extends MogomogoError {
	readonly code = "WEB_RTC_SERVER_PROVIDER_ERROR";
	/** The method of the provider which failed, when known */
	readonly operation: WebRtcServerOperation | undefined;
	/**
	 * What the provider tells about the failure (e.g. the HTTP status), typed by the provider.
	 * `undefined` when the provider threw something else, which is then in `cause`.
	 */
	readonly details: TDetails | undefined;

	constructor(
		message?: string,
		{
			operation,
			details,
			...options
		}: ErrorOptions & {
			operation?: WebRtcServerOperation | undefined;
			details?: TDetails | undefined;
		} = {},
	) {
		super(message, options);
		this.name = "WebRtcServerProviderError";
		this.operation = operation;
		this.details = details;
	}
}

/** Whether {@link thrown} is a {@link WebRtcServerProviderError} (including the ones of each provider) */
export const isWebRtcServerProviderError = (thrown: unknown): thrown is WebRtcServerProviderError =>
	hasMogomogoErrorCode(thrown, "WEB_RTC_SERVER_PROVIDER_ERROR");
