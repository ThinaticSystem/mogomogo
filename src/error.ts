/**
 * Base class of every error Mogomogo throws, on the server and in the browser
 *
 * Tell the errors apart with the `is...Error()` functions (e.g. `isWebRtcError()`),
 * or narrow the union types (`MogomogoServerError`, `MogomogoClientError`) by switching on `code`.
 * Both keep working when `instanceof` does not (e.g. two copies of Mogomogo are bundled)
 * and when the classes are reorganized, so prefer them to `instanceof`.
 *
 * The underlying error, if any, is in `cause`.
 *
 * Mogomogo does not wrap everything: bugs and misuse (e.g. a `TypeError`) are thrown as they are,
 * and an abort through an `AbortSignal` rejects with the `AbortError` of the signal, as the web platform does.
 */
export abstract class MogomogoError extends Error {
	/** Tells the kind of the error. Stable across versions, unlike the message. */
	abstract readonly code: string;

	constructor(message?: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "MogomogoError";
	}
}

/** Whether {@link thrown} is an error of Mogomogo with {@link code} (by its `code`, not by `instanceof`) */
export const hasMogomogoErrorCode = (thrown: unknown, code: string): boolean =>
	thrown instanceof Error && (thrown as { code?: unknown }).code === code;

const CODES = new Set([
	"SESSION_NOT_FOUND",
	"MOGOMOGO_NOT_FOUND",
	"STORAGE_PROVIDER_ERROR",
	"WEB_RTC_SERVER_PROVIDER_ERROR",
	"CF_REALTIME_API_ERROR",
	"WEB_RTC_ERROR",
	"MEDIA_INPUT_ERROR",
	"TRANSPORT_ERROR",
]);

/** Whether {@link thrown} is any error of Mogomogo */
export const isMogomogoError = (thrown: unknown): thrown is MogomogoError =>
	thrown instanceof Error && CODES.has((thrown as { code?: unknown }).code as string);
