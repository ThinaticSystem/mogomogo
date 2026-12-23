import { hasMogomogoErrorCode, isMogomogoError, MogomogoError } from "../error.ts";
import { messageOf } from "../util/wrap.ts";

/**
 * Why a WebRTC connection could not be made or was lost
 *
 * - `connectionTimedOut`: not connected within `connectionTimeout` (e.g. UDP blocked by a firewall, no TURN server)
 * - `connectionFailed`: the connection failed (ICE failed, the network changed, ...)
 * - `connectionClosed`: the connection was closed while connecting
 * - `trackNotReceived`: connected, but a track of the mutterer did not arrive
 * - `tracksNotOffered`: the WebRTC server did not offer the tracks to pull
 * - `negotiationFailed`: the browser refused the configuration or a session description (offer / answer)
 */
export type WebRtcErrorReason =
	| "connectionTimedOut"
	| "connectionFailed"
	| "connectionClosed"
	| "trackNotReceived"
	| "tracksNotOffered"
	| "negotiationFailed";

/** The WebRTC connection between the browser and the WebRTC server could not be made or was lost */
export class WebRtcError extends MogomogoError {
	readonly code = "WEB_RTC_ERROR";
	readonly reason: WebRtcErrorReason;

	/**
	 * Run a step of the negotiation, wrapping what the browser throws as `negotiationFailed`
	 * @throws {@link WebRtcError}
	 */
	static async negotiate<R>(step: string, process: () => R | Promise<R>): Promise<R> {
		try {
			return await process();
		} catch (thrown) {
			if (isMogomogoError(thrown)) throw thrown;
			throw new WebRtcError(`${step} failed: ${messageOf(thrown)}`, {
				reason: "negotiationFailed",
				cause: thrown,
			});
		}
	}

	constructor(
		message: string,
		{ reason, ...options }: ErrorOptions & { reason: WebRtcErrorReason },
	) {
		super(message, options);
		this.name = "WebRtcError";
		this.reason = reason;
	}
}

/**
 * Why the audio input could not be used
 *
 * - `notAllowed`: the user or the browser denied the permission of the microphone
 * - `notFound`: the input device is not there (unplugged, or no microphone at all)
 * - `notReadable`: the device is there but cannot be used (another app holds it, a hardware error, ...)
 * - `notSupported`: the browser cannot capture audio here (not a secure context such as `http:`, an in-app browser, ...)
 * - `processingFailed`: the audio could not be processed (e.g. an `AudioContext` could not be made)
 * - `unknown`: anything else
 */
export type MediaInputErrorReason =
	| "notAllowed"
	| "notFound"
	| "notReadable"
	| "notSupported"
	| "processingFailed"
	| "unknown";

const reasonOfMediaError = (thrown: unknown): MediaInputErrorReason => {
	if (!(thrown instanceof Error)) return "unknown";
	switch (thrown.name) {
		case "NotAllowedError":
		case "SecurityError":
			return "notAllowed";
		case "NotFoundError":
		case "OverconstrainedError":
			return "notFound";
		case "NotReadableError":
		case "AbortError":
			return "notReadable";
		case "NotSupportedError":
		case "TypeError":
			return "notSupported";
		default:
			return "unknown";
	}
};

/** The audio input could not be used */
export class MediaInputError extends MogomogoError {
	readonly code = "MEDIA_INPUT_ERROR";
	readonly reason: MediaInputErrorReason;

	/** Wrap an error of `getUserMedia()` and the like, telling the reason from its name */
	static from(
		thrown: unknown,
		reason: MediaInputErrorReason = reasonOfMediaError(thrown),
	): MediaInputError {
		if (isMediaInputError(thrown)) return thrown;
		return new MediaInputError(`Audio input failed: ${messageOf(thrown)}`, {
			reason,
			cause: thrown,
		});
	}

	constructor(
		message: string,
		{ reason, ...options }: ErrorOptions & { reason: MediaInputErrorReason },
	) {
		super(message, options);
		this.name = "MediaInputError";
		this.reason = reason;
	}
}

/** A method of the transport (or signaling) given by the application */
export type TransportOperation = "start" | "keepAlive" | "renegotiate" | "stop";

/**
 * The transport given by the application (the requests to your backend) failed
 *
 * The error your transport threw is in `cause`, so that you can read your own error (e.g. the error code of your API).
 */
export class TransportError extends MogomogoError {
	readonly code = "TRANSPORT_ERROR";
	readonly operation: TransportOperation;

	/**
	 * Call the transport, wrapping what it throws
	 * @throws {@link TransportError}
	 */
	static async call<R>(operation: TransportOperation, process: () => Promise<R>): Promise<R> {
		try {
			return await process();
		} catch (thrown) {
			if (isTransportError(thrown)) throw thrown;
			throw new TransportError(`Transport failed in ${operation}: ${messageOf(thrown)}`, {
				operation,
				cause: thrown,
			});
		}
	}

	constructor(
		message: string,
		{ operation, ...options }: ErrorOptions & { operation: TransportOperation },
	) {
		super(message, options);
		this.name = "TransportError";
		this.operation = operation;
	}
}

/**
 * Any error the client of Mogomogo throws (or passes to `end` and `backendReachable`).
 * Narrow it by switching on `code`, then on `reason` or `operation`.
 */
export type MogomogoClientError = WebRtcError | MediaInputError | TransportError;

/** Whether {@link thrown} is a {@link WebRtcError} */
export const isWebRtcError = (thrown: unknown): thrown is WebRtcError =>
	hasMogomogoErrorCode(thrown, "WEB_RTC_ERROR");

/** Whether {@link thrown} is a {@link MediaInputError} */
export const isMediaInputError = (thrown: unknown): thrown is MediaInputError =>
	hasMogomogoErrorCode(thrown, "MEDIA_INPUT_ERROR");

/** Whether {@link thrown} is a {@link TransportError} */
export const isTransportError = (thrown: unknown): thrown is TransportError =>
	hasMogomogoErrorCode(thrown, "TRANSPORT_ERROR");

/** Whether {@link thrown} is any {@link MogomogoClientError} */
export const isMogomogoClientError = (thrown: unknown): thrown is MogomogoClientError =>
	isWebRtcError(thrown) || isMediaInputError(thrown) || isTransportError(thrown);
