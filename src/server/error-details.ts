/**
 * Key of the type-only property by which an adapter (a provider) tells the type of `details`
 * of the errors it throws, e.g. the HTTP status of Cloudflare Realtime.
 *
 * Declare it in your adapter to have `Mogomogo#isWebRtcServerProviderError()` (or `isStorageProviderError()`)
 * narrow `details` to your type:
 *
 * @example
 * class MyProvider implements WebRtcServerProvider<{ status: number }> {
 *   declare readonly [ERROR_DETAILS]?: { status: number };
 *   // ...
 * }
 */
export const ERROR_DETAILS: unique symbol = Symbol("mogomogo.errorDetails");

/** The type of `details` of the errors thrown by an adapter ({@link ERROR_DETAILS}), `unknown` when not told */
export type ErrorDetailsOf<TAdapter> = TAdapter extends {
	readonly [ERROR_DETAILS]?: infer TDetails;
}
	? unknown extends TDetails
		? unknown
		: Exclude<TDetails, undefined>
	: unknown;
