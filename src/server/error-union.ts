import type { MogomogoNotFoundError, MogomogoSessionNotFoundError } from "./error.ts";
import type { StorageProviderError } from "./storage-provider/interface.ts";
import type { WebRtcServerProviderError } from "./web-rtc-server-provider/interface.ts";

import { isMogomogoNotFoundError, isMogomogoSessionNotFoundError } from "./error.ts";
import { isStorageProviderError } from "./storage-provider/interface.ts";
import { isWebRtcServerProviderError } from "./web-rtc-server-provider/interface.ts";

/**
 * Any error `Mogomogo` (the server side) throws.
 * Narrow it by switching on `code`, then on `reason` or `operation`.
 * The type parameters are the `details` of the providers: use `MogomogoServerErrorOf<typeof mogomogo>` to fill them.
 */
export type MogomogoServerError<
	TWebRtcServerErrorDetails = unknown,
	TStorageErrorDetails = unknown,
> =
	| MogomogoSessionNotFoundError
	| MogomogoNotFoundError
	| StorageProviderError<TStorageErrorDetails>
	| WebRtcServerProviderError<TWebRtcServerErrorDetails>;

/** Whether {@link thrown} is any {@link MogomogoServerError} */
export const isMogomogoServerError = (thrown: unknown): thrown is MogomogoServerError =>
	isMogomogoSessionNotFoundError(thrown) ||
	isMogomogoNotFoundError(thrown) ||
	isStorageProviderError(thrown) ||
	isWebRtcServerProviderError(thrown);
