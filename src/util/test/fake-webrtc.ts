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

export class FakeMediaStreamTrack extends EventTarget {
	readonly id = crypto.randomUUID();
	readonly kind = "audio";
	contentHint = "";
	stopped = false;
	readonly channelCount: number;
	constructor(channelCount = 2) {
		super();
		this.channelCount = channelCount;
	}
	getSettings() {
		return { channelCount: this.channelCount };
	}
	stop() {
		this.stopped = true;
	}
	/** The device went away (unplugged, ...): `ended` is fired, unlike `stop()` */
	endByItself() {
		this.stopped = true;
		this.dispatchEvent(new Event("ended"));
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
	/** Make the next connections misbehave */
	static failures = { neverConnect: false, dropTracks: false };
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
		if (description.type === "offer" && !FakePeerConnection.failures.dropTracks) {
			// Tracks offered by the WebRTC server arrive
			const track = new FakeMediaStreamTrack();
			const event = Object.assign(new Event("track"), {
				track,
				transceiver: { mid: "0" },
				receiver: {},
			});
			queueMicrotask(() => this.dispatchEvent(event));
		}
		if (!FakePeerConnection.failures.neverConnect)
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

/** Records the scheduled changes instead of changing the value over time */
export class FakeAudioParam {
	value = 1;
	readonly events: { type: string; value?: number; time: number }[] = [];
	cancelScheduledValues(time: number) {
		this.events.push({ type: "cancel", time });
	}
	setValueAtTime(value: number, time: number) {
		this.events.push({ type: "set", value, time });
		this.value = value;
	}
	linearRampToValueAtTime(value: number, time: number) {
		this.events.push({ type: "ramp", value, time });
	}
}

export class FakeAudioNode {
	readonly gain = new FakeAudioParam();
	readonly connections: { to: FakeAudioNode; output: number }[] = [];
	disconnected = false;
	channelCount = 2;
	channelCountMode = "max";
	channelInterpretation = "speakers";
	readonly type: string;
	readonly stream: FakeMediaStream | undefined;
	constructor(type: string, stream?: FakeMediaStream) {
		this.type = type;
		this.stream = stream;
	}
	connect(to: FakeAudioNode, output = 0) {
		this.connections.push({ to, output });
		return to;
	}
	disconnect() {
		this.disconnected = true;
	}
}

/** Records the audio graph instead of processing audio */
export class FakeAudioContext {
	static instances: FakeAudioContext[] = [];
	readonly nodes: FakeAudioNode[] = [];
	state = "suspended";
	currentTime = 0;
	constructor() {
		FakeAudioContext.instances.push(this);
	}
	#node(type: string, stream?: FakeMediaStream) {
		const node = new FakeAudioNode(type, stream);
		this.nodes.push(node);
		return node;
	}
	createMediaStreamSource(stream: FakeMediaStream) {
		return this.#node("source", stream);
	}
	createMediaStreamDestination() {
		return this.#node("destination", new FakeMediaStream([new FakeMediaStreamTrack(2)]));
	}
	createChannelSplitter() {
		return this.#node("splitter");
	}
	createGain() {
		return this.#node("gain");
	}
	async resume() {
		this.state = "running";
	}
	async close() {
		this.state = "closed";
	}
}

/** Install the fakes as globals */
export const installFakeWebRtc = () => {
	Object.assign(globalThis, {
		RTCPeerConnection: FakePeerConnection,
		MediaStream: FakeMediaStream,
		AudioContext: FakeAudioContext,
	});
};

/**
 * @param opts.permitted Whether the permission of the microphone is granted. `getUserMedia()` grants it.
 * @param opts.devices The IDs of the input devices which can be captured
 */
export const fakeMediaDevices = ({
	channelCount = 2,
	permitted = true,
	devices = ["mic"],
}: { channelCount?: number; permitted?: boolean; devices?: string[] } = {}) => {
	const state = { permitted, requests: [] as MediaStreamConstraints[] };
	const mediaDevices = {
		getUserMedia: async (constraints: MediaStreamConstraints) => {
			state.requests.push(constraints);
			const audio = constraints.audio as MediaTrackConstraints | true;
			const exact =
				audio === true ? undefined : (audio.deviceId as { exact?: string } | undefined)?.exact;
			if (exact !== undefined && !devices.includes(exact))
				throw Object.assign(new Error("No such device"), { name: "OverconstrainedError" });
			state.permitted = true;
			return new FakeMediaStream([new FakeMediaStreamTrack(channelCount)]);
		},
		enumerateDevices: async () => [
			...devices.map((deviceId) =>
				state.permitted
					? { kind: "audioinput", deviceId, label: `Mic ${deviceId}` }
					: { kind: "audioinput", deviceId: "", label: "" },
			),
			{
				kind: "audiooutput",
				deviceId: state.permitted ? "speaker" : "",
				label: state.permitted ? "Speaker" : "",
			},
		],
	};
	return Object.assign(mediaDevices as unknown as MediaDevices, { state });
};
