import type { SessionDescription, SessionDescriptionSdp } from "../../../types.ts";
import type { WebRtcServerProvider } from "../../interface.ts";
import type { CommonOpts } from "./api-client/common.ts";
import type { CfRealtimeErrorDetails } from "./error.ts";

import { ERROR_DETAILS } from "../../../error-details.ts";
import { closeTrack } from "./api-client/client/close-track.ts";
import { createSession } from "./api-client/client/create-session.ts";
import { createTrack } from "./api-client/client/create-track.ts";
import { renegotiateSession } from "./api-client/client/renegotiate-session.ts";
import { CfRealtimeWebRtcServerProviderError } from "./error.ts";

export interface CfRealtimeWebRtcServerProviderConfig {
	/** App secret of the Cloudflare Realtime SFU app */
	apiToken: string;
	/** App ID of the Cloudflare Realtime SFU app */
	appId: string;
	/**
	 * @default `https://rtc.live.cloudflare.com/v1`
	 */
	baseUrl?: string | undefined;
	/**
	 * @default globalThis.fetch
	 */
	fetch?: typeof globalThis.fetch | undefined;
}

/** {@link WebRtcServerProvider} for Cloudflare Realtime SFU */
export class CfRealtimeWebRtcServerProvider implements WebRtcServerProvider<CfRealtimeErrorDetails> {
	declare readonly [ERROR_DETAILS]?: CfRealtimeErrorDetails;

	readonly #apiToken: string;
	readonly #appId: string;
	readonly #opts: CommonOpts;

	constructor({ apiToken, appId, baseUrl, fetch }: CfRealtimeWebRtcServerProviderConfig) {
		this.#apiToken = apiToken;
		this.#appId = appId;
		this.#opts = {
			...(baseUrl !== undefined ? { baseUrl } : {}),
			...(fetch !== undefined ? { fetch } : {}),
		};
	}

	async createSession(): Promise<{
		sessionId: string;
	}> {
		return CfRealtimeWebRtcServerProviderError.wrapThrown("createSession", async () => {
			const result = await createSession(
				{
					path: {
						appId: this.#appId,
					},
					header: {
						apiToken: this.#apiToken,
					},
				},
				this.#opts,
			);
			return {
				sessionId: result.sessionId,
			};
		});
	}

	// #region Overload declarations
	createTrack(opts: {
		kind: "send";
		sessionId: string;
		sessionDescription: SessionDescriptionSdp;
		tracks: readonly {
			mid: string;
			trackName: string;
		}[];
	}): Promise<{
		sessionDescription: SessionDescription;
	}>;
	createTrack(opts: {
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
	// #endregion
	async createTrack(
		opts:
			| {
					kind: "send";
					sessionId: string;
					sessionDescription: SessionDescriptionSdp;
					tracks: readonly {
						trackName: string;
						mid: string;
					}[];
			  }
			| {
					kind: "receive";
					sessionId: string;
					tracks: readonly {
						sessionId: string;
						trackName: string;
					}[];
			  },
	): Promise<{
		tracks: {
			mid: string;
		}[];
		requiresImmediateRenegotiation: boolean;
		sessionDescription: SessionDescription;
	}> {
		return CfRealtimeWebRtcServerProviderError.wrapThrown("createTrack", async () => {
			const result = await createTrack(
				{
					path: {
						appId: this.#appId,
						sessionId: opts.sessionId,
					},
					header: {
						apiToken: this.#apiToken,
					},
					body:
						opts.kind === "send"
							? // send
								{
									sessionDescription: {
										type: "offer",
										sdp: opts.sessionDescription.sdp,
									},
									tracks: opts.tracks.map((track) => ({
										...track,
										location: "local",
									})),
								}
							: // receive
								{
									tracks: opts.tracks.map((track) => ({
										...track,
										location: "remote",
									})),
								},
				},
				this.#opts,
			);

			CfRealtimeWebRtcServerProviderError.throwIfErrorResponse("createTrack", result);

			return {
				sessionDescription: result.sessionDescription as SessionDescription,
				tracks: result.tracks as Required<NonNullable<typeof result.tracks>[number]>[],
				requiresImmediateRenegotiation: result.requiresImmediateRenegotiation ?? false,
			};
		});
	}

	async renegotiateSession(opts: {
		sessionId: string;
		sessionDescription: SessionDescriptionSdp;
	}): Promise<void> {
		return CfRealtimeWebRtcServerProviderError.wrapThrown("renegotiateSession", async () => {
			const result = await renegotiateSession(
				{
					path: {
						appId: this.#appId,
						sessionId: opts.sessionId,
					},
					header: {
						apiToken: this.#apiToken,
					},
					body: {
						sessionDescription: {
							type: "answer",
							sdp: opts.sessionDescription.sdp,
						},
					},
				},
				this.#opts,
			);

			CfRealtimeWebRtcServerProviderError.throwIfErrorResponse("renegotiateSession", result);
		});
	}

	async closeTrack(opts: {
		kind: "send" | "receive";
		sessionId: string;
		sessionDescription?: SessionDescriptionSdp | undefined;
		tracks: readonly {
			mid: string;
		}[];
	}): Promise<void> {
		return CfRealtimeWebRtcServerProviderError.wrapThrown("closeTrack", async () => {
			const result = await closeTrack(
				{
					path: {
						appId: this.#appId,
						sessionId: opts.sessionId,
					},
					header: {
						apiToken: this.#apiToken,
					},
					body:
						opts.sessionDescription !== undefined
							? {
									sessionDescription: {
										type: opts.kind === "send" ? "offer" : "answer",
										sdp: opts.sessionDescription.sdp,
									},
									tracks: opts.tracks,
									force: false,
								}
							: // Stop the data flow without renegotiation
								{
									tracks: opts.tracks,
									force: true,
								},
				},
				this.#opts,
			);

			CfRealtimeWebRtcServerProviderError.throwIfErrorResponse("closeTrack", result);
		});
	}
}
