import type { SessionDescription, SessionDescriptionSdp } from "../server/types.ts";
import type { ConnectionState } from "./peer.ts";
import type { OpusParameters } from "./sdp.ts";

import { TransportError, WebRtcError } from "./error.ts";
import {
	createPeerConnection,
	DEFAULT_RTC_CONFIGURATION,
	onConnectionStateChange,
	waitForConnection,
} from "./peer.ts";
import { applyOpusParameters } from "./sdp.ts";

/**
 * Signaling of a tapper: forward the requests to your backend, which calls `Mogomogo#startTapping()` etc.
 */
export interface TapperSignaling {
	startTapping(): Promise<
		{
			tracks: { mid: string }[];
		} & (
			| { requiresImmediateRenegotiation: false }
			| { requiresImmediateRenegotiation: true; sessionDescription: SessionDescription }
		)
	>;
	renegotiate(request: { sessionDescription: SessionDescription }): Promise<void>;
	/**
	 * @param request.sessionDescription Omitted when the connection is closed without renegotiation
	 */
	stopTapping(request: { sessionDescription?: SessionDescriptionSdp | undefined }): Promise<void>;
}

export interface TapperOptions {
	signaling: TapperSignaling;
	/**
	 * Opus parameters put in our answer, e.g. `{ stereo: true }` to decode in stereo
	 */
	opus?: OpusParameters | undefined;
	rtcConfiguration?: RTCConfiguration | undefined;
	/**
	 * `RTCRtpReceiver.jitterBufferTarget` in milliseconds.
	 * A larger value trades latency for robustness against network jitter.
	 */
	jitterBufferTarget?: number | undefined;
	/**
	 * Milliseconds to wait for the connection and the tracks
	 * @default 10_000
	 */
	connectionTimeout?: number | undefined;
}

/** Pulls the tracks of a mutterer via a WebRTC server */
export class Tapper {
	readonly #peerConnection: RTCPeerConnection;
	readonly #signaling: TapperSignaling;
	readonly #stream: MediaStream;
	#stopped = false;

	private constructor({
		peerConnection,
		signaling,
		stream,
	}: {
		peerConnection: RTCPeerConnection;
		signaling: TapperSignaling;
		stream: MediaStream;
	}) {
		this.#peerConnection = peerConnection;
		this.#signaling = signaling;
		this.#stream = stream;
	}

	/**
	 * Start tapping
	 *
	 * Nothing is left behind when it fails: the connection is closed.
	 * @throws {@link WebRtcError} When the connection cannot be established
	 * @throws {@link TransportError} When {@link TapperSignaling.startTapping} or `renegotiate` fails
	 */
	static async start({
		signaling,
		opus,
		rtcConfiguration = DEFAULT_RTC_CONFIGURATION,
		jitterBufferTarget,
		connectionTimeout = 10_000,
	}: TapperOptions): Promise<Tapper> {
		const peerConnection = await createPeerConnection(rtcConfiguration);
		try {
			const started = await TransportError.call("start", () => signaling.startTapping());
			if (!started.requiresImmediateRenegotiation)
				throw new WebRtcError("The WebRTC server did not offer the tracks", {
					reason: "tracksNotOffered",
				});

			const tracks = Promise.all(
				started.tracks.map(
					({ mid }) =>
						new Promise<MediaStreamTrack>((resolve, reject) => {
							const timer = setTimeout(() => {
								peerConnection.removeEventListener("track", onTrack);
								reject(
									new WebRtcError(`Track (mid: ${mid}) did not arrive`, {
										reason: "trackNotReceived",
									}),
								);
							}, connectionTimeout);
							const onTrack = ({ transceiver, track, receiver }: RTCTrackEvent) => {
								if (transceiver.mid !== mid) return;
								clearTimeout(timer);
								peerConnection.removeEventListener("track", onTrack);
								if (jitterBufferTarget !== undefined) {
									// Not in the DOM typings yet
									(
										receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null }
									).jitterBufferTarget = jitterBufferTarget;
								}
								resolve(track);
							};
							peerConnection.addEventListener("track", onTrack);
						}),
				),
			);
			// Avoid an unhandled rejection while awaiting other steps
			tracks.catch(() => {});

			const connected = waitForConnection(peerConnection, { timeout: connectionTimeout });
			connected.catch(() => {});

			const sdp = await WebRtcError.negotiate("Answering the offer", async () => {
				await peerConnection.setRemoteDescription(started.sessionDescription);
				const answer = await peerConnection.createAnswer();
				const sdp = opus ? applyOpusParameters(answer.sdp ?? "", opus) : (answer.sdp ?? "");
				await peerConnection.setLocalDescription({ type: "answer", sdp });
				return sdp;
			});
			await TransportError.call("renegotiate", () =>
				signaling.renegotiate({ sessionDescription: { type: "answer", sdp } }),
			);

			// Connected first: a track missing after connecting tells more than a connection timing out
			await connected;
			const stream = new MediaStream(await tracks);

			return new Tapper({ peerConnection, signaling, stream });
		} catch (error) {
			peerConnection.close();
			throw error;
		}
	}

	get peerConnection(): RTCPeerConnection {
		return this.#peerConnection;
	}

	/** The stream of the mutterer. Attach it to an `<audio>` / `<video>` element. */
	get stream(): MediaStream {
		return this.#stream;
	}

	get connectionState(): ConnectionState {
		return this.#peerConnection.connectionState;
	}

	/** Subscribe to the connection state. Returns a function to unsubscribe. */
	onConnectionStateChange(listener: (state: ConnectionState) => void): () => void {
		return onConnectionStateChange(this.#peerConnection, listener);
	}

	/**
	 * Stop tapping and close the connection
	 *
	 * The connection is closed at once, before this returns its promise.
	 * @throws {@link TransportError} When {@link TapperSignaling.stopTapping} fails (the connection is closed anyway)
	 */
	async stop(): Promise<void> {
		if (this.#stopped) return;
		this.close();
		await TransportError.call("stop", () => this.#signaling.stopTapping({}));
	}

	/**
	 * Close the connection without telling the backend
	 * (e.g. the session on the backend is stopped or replaced by other means)
	 */
	close(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#peerConnection.close();
	}
}
