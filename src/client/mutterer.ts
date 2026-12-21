import type { PublishedTrack, SessionDescription, SessionDescriptionSdp } from "../server/types.ts";
import type { AudioProfile } from "./audio.ts";
import type { ConnectionState } from "./peer.ts";

import { MogomogoClientError } from "./error.ts";
import { DEFAULT_RTC_CONFIGURATION, onConnectionStateChange, waitForConnection } from "./peer.ts";
import { applyOpusParameters } from "./sdp.ts";

/**
 * Signaling of a mutterer: forward the requests to your backend, which calls `Mogomogo#startMuttering()` etc.
 */
export interface MuttererSignaling {
	startMuttering(request: {
		sessionDescription: SessionDescription;
		tracks: PublishedTrack[];
	}): Promise<{ sessionDescription: SessionDescription }>;
	/**
	 * @param request.sessionDescription Omitted when the connection is closed without renegotiation
	 */
	stopMuttering(request: { sessionDescription?: SessionDescriptionSdp | undefined }): Promise<void>;
}

export interface MuttererOptions {
	/** Tracks of this stream are published */
	stream: MediaStream;
	signaling: MuttererSignaling;
	/** Encoding settings. `contentHint` and `constraints` are ignored here. */
	profile?: Pick<AudioProfile, "opus" | "maxBitrate"> | undefined;
	rtcConfiguration?: RTCConfiguration | undefined;
	/**
	 * Milliseconds to wait for the connection
	 * @default 10_000
	 */
	connectionTimeout?: number | undefined;
}

/** Publishes local tracks via a WebRTC server */
export class Mutterer {
	readonly #peerConnection: RTCPeerConnection;
	readonly #signaling: MuttererSignaling;
	readonly #transceivers: readonly RTCRtpTransceiver[];
	readonly #profile: MuttererOptions["profile"];
	#stream: MediaStream;
	#stopped = false;

	private constructor({
		peerConnection,
		signaling,
		transceivers,
		profile,
		stream,
	}: {
		peerConnection: RTCPeerConnection;
		signaling: MuttererSignaling;
		transceivers: readonly RTCRtpTransceiver[];
		profile: MuttererOptions["profile"];
		stream: MediaStream;
	}) {
		this.#peerConnection = peerConnection;
		this.#signaling = signaling;
		this.#transceivers = transceivers;
		this.#profile = profile;
		this.#stream = stream;
	}

	/**
	 * Start muttering
	 * @throws {@link MogomogoClientError} When the connection cannot be established
	 */
	static async start({
		stream,
		signaling,
		profile,
		rtcConfiguration = DEFAULT_RTC_CONFIGURATION,
		connectionTimeout = 10_000,
	}: MuttererOptions): Promise<Mutterer> {
		const peerConnection = new RTCPeerConnection(rtcConfiguration);
		try {
			const transceivers = stream
				.getTracks()
				.map((track) =>
					peerConnection.addTransceiver(track, { direction: "sendonly", streams: [stream] }),
				);

			const offer = await peerConnection.createOffer();
			await peerConnection.setLocalDescription(offer);
			const localDescription = peerConnection.localDescription;
			if (!localDescription) throw new MogomogoClientError("No local description");

			const { sessionDescription } = await signaling.startMuttering({
				sessionDescription: {
					type: "offer",
					sdp: localDescription.sdp,
				},
				tracks: transceivers.map(({ mid, sender }) => {
					if (mid === null || !sender.track)
						throw new MogomogoClientError("Transceiver is not negotiated");
					return { trackName: sender.track.id, mid };
				}),
			});

			const connected = waitForConnection(peerConnection, { timeout: connectionTimeout });
			await peerConnection.setRemoteDescription({
				type: sessionDescription.type,
				// The answer tells our encoder how to encode (stereo, bitrate, DTX, ...)
				sdp: profile
					? applyOpusParameters(sessionDescription.sdp, profile.opus)
					: sessionDescription.sdp,
			});
			await connected;

			const mutterer = new Mutterer({
				peerConnection,
				signaling,
				transceivers,
				profile,
				stream,
			});
			await mutterer.#applyEncodingParameters();
			return mutterer;
		} catch (error) {
			peerConnection.close();
			throw error;
		}
	}

	async #applyEncodingParameters() {
		const maxBitrate = this.#profile?.maxBitrate;
		if (maxBitrate === undefined) return;

		await Promise.all(
			this.#transceivers
				.filter(({ receiver }) => receiver.track.kind === "audio")
				.map(async ({ sender }) => {
					const parameters = sender.getParameters();
					if (parameters.encodings.length === 0) parameters.encodings = [{}];
					for (const encoding of parameters.encodings) {
						encoding.maxBitrate = maxBitrate;
						encoding.priority = "high";
						encoding.networkPriority = "high";
					}
					await sender.setParameters(parameters);
				}),
		);
	}

	get peerConnection(): RTCPeerConnection {
		return this.#peerConnection;
	}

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
	 * Replace the published tracks without renegotiation (e.g. to switch the input device)
	 *
	 * Tracks are matched by kind in order. Tracks of a kind which was not published at start are ignored.
	 */
	async replaceStream(stream: MediaStream): Promise<void> {
		const remaining = [...this.#transceivers];
		await Promise.all(
			stream.getTracks().map((track) => {
				const index = remaining.findIndex(({ receiver }) => receiver.track.kind === track.kind);
				if (index === -1) return;
				const [transceiver] = remaining.splice(index, 1);
				return transceiver!.sender.replaceTrack(track);
			}),
		);
		this.#stream = stream;
	}

	/**
	 * Stop muttering and close the connection
	 * @param opts.stopTracks Whether to stop the tracks of the stream as well
	 */
	async stop({ stopTracks = true }: { stopTracks?: boolean } = {}): Promise<void> {
		if (this.#stopped) return;
		this.#stopped = true;

		this.#peerConnection.close();
		if (stopTracks) for (const track of this.#stream.getTracks()) track.stop();
		await this.#signaling.stopMuttering({});
	}
}
