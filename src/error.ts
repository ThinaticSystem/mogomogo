/**
 * Base class of every error Mogomogo throws, on the server and in the browser
 *
 * Catch this to handle all the failures Mogomogo expects (a session gone, the WebRTC server or the storage failing,
 * the connection failing, ...), and switch on {@link MogomogoError.code} to tell them apart.
 * `code` keeps working when `instanceof` does not (e.g. two copies of Mogomogo are bundled).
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
