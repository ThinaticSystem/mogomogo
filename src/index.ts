/**
 * Server-side API of Mogomogo
 * @module
 */
export type { MogomogoConfig } from "./server/core.ts";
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

export { Mogomogo } from "./server/core.ts";
export {
	MogomogoError,
	MogomogoNotFoundError,
	MogomogoSessionNotFoundError,
} from "./server/error.ts";
export { StorageProviderError } from "./server/storage-provider/interface.ts";
export { MemoryStorageProvider } from "./server/storage-provider/provider/memory/provider.ts";
export { WebRtcServerProviderError } from "./server/web-rtc-server-provider/interface.ts";
