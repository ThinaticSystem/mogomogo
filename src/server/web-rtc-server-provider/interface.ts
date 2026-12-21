import type { SessionDescription, SessionDescriptionSdp } from "../types.ts";

/**
 * Adapter to a WebRTC server (an SFU)
 *
 * Implement this interface to use a WebRTC server other than the bundled ones.
 */
export interface WebRtcServerProvider {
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

export class WebRtcServerProviderError extends Error {
	constructor(message?: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "WebRtcServerProviderError";
	}
}
