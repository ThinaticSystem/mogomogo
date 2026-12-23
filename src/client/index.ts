/**
 * Browser-side client of Mogomogo
 * @module
 */
export type { PublishedTrack, SessionDescription, SessionDescriptionSdp } from "../server/types.ts";
export type { AudioProfile } from "./audio.ts";
export type { ChannelMode, ChannelRouting, RouteChannelsOptions } from "./channel.ts";
export type { MuttererOptions, MuttererSignaling } from "./mutterer.ts";
export type { ConnectionState } from "./peer.ts";
export type {
	MediaInputErrorReason,
	MogomogoClientError,
	TransportOperation,
	WebRtcErrorReason,
} from "./error.ts";
export type { OpusParameters } from "./sdp.ts";
export type {
	KeepAliveResult,
	MutteringSessionEvents,
	MutteringSessionOptions,
	MutteringTransport,
	SessionEndReason,
	TappingSessionOptions,
	TappingTransport,
} from "./session.ts";
export type { TapperOptions, TapperSignaling } from "./tapper.ts";

export {
	AUDIO_PROFILES,
	getAudioStream,
	isAudioInputPermitted,
	isDeviceUnavailableError,
	listAudioInputDevices,
	withMaxBitrate,
} from "./audio.ts";
export { CHANNEL_MODES, routeChannels } from "./channel.ts";
export { isMogomogoError, MogomogoError } from "../error.ts";
export {
	isMediaInputError,
	isMogomogoClientError,
	isTransportError,
	isWebRtcError,
	MediaInputError,
	TransportError,
	WebRtcError,
} from "./error.ts";
export { Mutterer } from "./mutterer.ts";
export { DEFAULT_RTC_CONFIGURATION } from "./peer.ts";
export { applyOpusParameters } from "./sdp.ts";
export { isVolumeAdjustable, MutteringSession, TappingSession } from "./session.ts";
export { Tapper } from "./tapper.ts";
