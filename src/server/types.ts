/**
 * Session description exchanged between a browser and a WebRTC server
 *
 * Structurally compatible with `RTCSessionDescriptionInit` of the DOM,
 * but defined here so that server-side code does not depend on the DOM library.
 */
export interface SessionDescription {
	type: "offer" | "answer";
	sdp: string;
}

/** Session description sent from a browser where its type is implied by the API */
export interface SessionDescriptionSdp {
	sdp: string;
}

/** A track published by a mutterer */
export interface PublishedTrack {
	trackName: string;
	mid: string;
}
