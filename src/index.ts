/**
 * Server-side API of Mogomogo
 * @module
 */
export type { MogomogoConfig, MogomogoServerErrorOf } from "./server/core.ts";
export type { ErrorDetailsOf } from "./server/error-details.ts";
export type {
	MogomogoSessionId,
	MuttererSession,
	MogomogoRecord,
	MogomogoKey,
	StorageProvider,
	TapperSession,
	WebRtcServerSessionId,
} from "./server/storage-provider/interface.ts";
export type { PublishedTrack, SessionDescription, SessionDescriptionSdp } from "./server/types.ts";
export type { WebRtcServerProvider } from "./server/web-rtc-server-provider/interface.ts";

export type { MogomogoSessionNotFoundReason } from "./server/error.ts";
export type { StorageOperation } from "./server/storage-provider/interface.ts";
export type { WebRtcServerOperation } from "./server/web-rtc-server-provider/interface.ts";

export type { MogomogoServerError } from "./server/error-union.ts";

export { isMogomogoError, MogomogoError } from "./error.ts";
export { Mogomogo } from "./server/core.ts";
export { ERROR_DETAILS } from "./server/error-details.ts";
export { isMogomogoServerError } from "./server/error-union.ts";
export {
	isMogomogoNotFoundError,
	isMogomogoSessionNotFoundError,
	MogomogoNotFoundError,
	MogomogoSessionNotFoundError,
} from "./server/error.ts";
export {
	isStorageProviderError,
	StorageProviderError,
} from "./server/storage-provider/interface.ts";
export { MemoryStorageProvider } from "./server/storage-provider/provider/memory/provider.ts";
export {
	isWebRtcServerProviderError,
	WebRtcServerProviderError,
} from "./server/web-rtc-server-provider/interface.ts";
