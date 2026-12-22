/**
 * Just enough of WebRTC and media elements to drive `mogomogo/client` in Node.js
 */

const SDP = [
	"v=0",
	"m=audio 9 UDP/TLS/RTP/SAVPF 111",
	"a=mid:0",
	"a=rtpmap:111 opus/48000/2",
	"a=fmtp:111 minptime=10",
	"",
].join("\r\n");

export class FakeMediaStreamTrack {
	readonly id = crypto.randomUUID();
	readonly kind = "audio";
	contentHint = "";
	stopped = false;
	stop() {
		this.stopped = true;
	}
}

export class FakeMediaStream {
	readonly #tracks: FakeMediaStreamTrack[];
	constructor(tracks: FakeMediaStreamTrack[] = [new FakeMediaStreamTrack()]) {
		this.#tracks = tracks;
	}
	getTracks() {
		return this.#tracks;
	}
	getAudioTracks() {
		return this.#tracks;
	}
}

export class FakePeerConnection extends EventTarget {
	static instances: FakePeerConnection[] = [];
	connectionState: RTCPeerConnectionState = "new";
	localDescription: RTCSessionDescriptionInit | null = null;
	remoteDescription: RTCSessionDescriptionInit | null = null;
	readonly transceivers: unknown[] = [];

	constructor() {
		super();
		FakePeerConnection.instances.push(this);
	}

	addTransceiver(track: FakeMediaStreamTrack) {
		const transceiver = {
			mid: `${this.transceivers.length}`,
			sender: {
				track,
				getParameters: () => ({ encodings: [] }),
				setParameters: async () => {},
				replaceTrack: async (next: FakeMediaStreamTrack) => {
					transceiver.sender.track = next;
				},
			},
			receiver: { track: { kind: track.kind } },
		};
		this.transceivers.push(transceiver);
		return transceiver;
	}

	async createOffer() {
		return { type: "offer" as const, sdp: SDP };
	}

	async createAnswer() {
		return { type: "answer" as const, sdp: SDP };
	}

	async setLocalDescription(description: RTCSessionDescriptionInit) {
		this.localDescription = description;
	}

	async setRemoteDescription(description: RTCSessionDescriptionInit) {
		this.remoteDescription = description;
		if (description.type === "offer") {
			// Tracks offered by the WebRTC server arrive
			const track = new FakeMediaStreamTrack();
			const event = Object.assign(new Event("track"), {
				track,
				transceiver: { mid: "0" },
				receiver: {},
			});
			queueMicrotask(() => this.dispatchEvent(event));
		}
		queueMicrotask(() => this.setConnectionState("connected"));
	}

	setConnectionState(state: RTCPeerConnectionState) {
		this.connectionState = state;
		this.dispatchEvent(new Event("connectionstatechange"));
	}

	close() {
		this.connectionState = "closed";
	}
}

export class FakeMediaElement {
	srcObject: unknown = null;
	volume = 1;
	paused = true;
	blockAutoplay = false;
	async play() {
		if (this.blockAutoplay) throw new DOMException("Blocked", "NotAllowedError");
		this.paused = false;
	}
	pause() {
		this.paused = true;
	}
}

/** Install the fakes as globals */
export const installFakeWebRtc = () => {
	Object.assign(globalThis, {
		RTCPeerConnection: FakePeerConnection,
		MediaStream: FakeMediaStream,
	});
};

export const fakeMediaDevices = () =>
	({
		getUserMedia: async () => new FakeMediaStream(),
		enumerateDevices: async () => [
			{ kind: "audioinput", deviceId: "mic", label: "Mic" },
			{ kind: "audiooutput", deviceId: "speaker", label: "Speaker" },
		],
	}) as unknown as MediaDevices;
