import type { MogomogoError } from "../error.ts";
import type { PublishedTrack, SessionDescription, SessionDescriptionSdp } from "../server/types.ts";
import type { AudioProfile } from "./audio.ts";
import type { ChannelMode, ChannelRouting } from "./channel.ts";
import type { OpusParameters } from "./sdp.ts";

import {
	AUDIO_PROFILES,
	getAudioStream,
	isDeviceUnavailableError,
	withMaxBitrate,
} from "./audio.ts";
import { routeChannels } from "./channel.ts";
import { Emitter } from "./emitter.ts";
import { TransportError, WebRtcError } from "./error.ts";
import { Mutterer } from "./mutterer.ts";
import { DEFAULT_RTC_CONFIGURATION } from "./peer.ts";
import { Tapper } from "./tapper.ts";

const DEFAULT_KEEP_ALIVE_INTERVAL = 20_000;

const abortError = () => new DOMException("The operation was aborted", "AbortError");

/**
 * How a muttering session talks to your backend
 *
 * Forward each request to your backend, which calls the method of `Mogomogo` written in the comment
 * after checking who the user is.
 */
export interface MutteringTransport {
	/** `Mogomogo#openMogomogo()` (or `startMuttering()`) */
	start(request: { sessionDescription: SessionDescription; tracks: PublishedTrack[] }): Promise<{
		mogomogoSessionId: string;
		sessionDescription: SessionDescription;
	}>;
	/**
	 * `Mogomogo#keepMutteringAlive()`
	 *
	 * Resolve `{ isActive: false }` when the backend says the session is gone (`MogomogoSessionNotFoundError`),
	 * with `reason: "replaced"` when its `reason` is `replaced`.
	 * Reject on other errors such as network errors: they are retried.
	 */
	keepAlive(request: { mogomogoSessionId: string }): Promise<KeepAliveResult>;
	/** `Mogomogo#stopMuttering()` */
	stop(request: {
		mogomogoSessionId: string;
		sessionDescription?: SessionDescriptionSdp | undefined;
	}): Promise<void>;
}

/**
 * How a tapping session talks to your backend
 *
 * Forward each request to your backend, which calls the method of `Mogomogo` written in the comment.
 */
export interface TappingTransport {
	/** `Mogomogo#tapMogomogo()` (or `startTapping()`) */
	start(): Promise<
		{
			mogomogoSessionId: string;
			tracks: { mid: string }[];
		} & (
			| { requiresImmediateRenegotiation: false }
			| { requiresImmediateRenegotiation: true; sessionDescription: SessionDescription }
		)
	>;
	/** `Mogomogo#renegotiateTapperSession()` */
	renegotiate(request: {
		mogomogoSessionId: string;
		sessionDescription: SessionDescription;
	}): Promise<void>;
	/**
	 * `Mogomogo#keepTappingAlive()`
	 *
	 * Resolve `{ isActive: false }` when the tapper session is gone (`MogomogoSessionNotFoundError`)
	 * or the mutterer is no longer active (`isMuttererActive: false`).
	 * Reject on other errors such as network errors: they are retried.
	 */
	keepAlive(request: { mogomogoSessionId: string }): Promise<KeepAliveResult>;
	/** `Mogomogo#stopTapping()` */
	stop(request: {
		mogomogoSessionId: string;
		sessionDescription?: SessionDescriptionSdp | undefined;
	}): Promise<void>;
}

/**
 * Why a session ended
 *
 * - `stopped`: `stop()` was called
 * - `sessionLost`: the backend says the session is gone (timed out, stopped elsewhere, the mutterer stopped, ...)
 * - `replaced`: the backend says another session has taken over (e.g. the user started muttering again in another tab)
 * - `backendUnreachable`: keep-alives kept failing for `backendUnreachableTimeout` (e.g. the network is down),
 *   after which the backend must have timed the session out
 * - `connectionFailed`: the WebRTC connection failed
 */
export type SessionEndReason =
	| "stopped"
	| "sessionLost"
	| "replaced"
	| "backendUnreachable"
	| "connectionFailed";

/** What the transport resolves for a keep-alive */
export type KeepAliveResult =
	| { isActive: true; tappersCount: number }
	| {
			isActive: false;
			/** `replaced` when another session has taken over. Omit it otherwise. */
			reason?: "replaced" | undefined;
	  };

interface SessionEvents {
	/** The number of active tappers changed */
	tappersCount: [count: number];
	/**
	 * Whether the backend answers keep-alives: `false` when one fails, `true` when one succeeds again.
	 * The session ends with `backendUnreachable` when it stays `false` for `backendUnreachableTimeout`.
	 * @param error The failure of the keep-alive, when `false`
	 */
	backendReachable: [reachable: boolean, error: TransportError | undefined];
	/**
	 * The session ended. Emitted once, after everything of the session has been released.
	 * The listeners are removed after this: start a new session to go on.
	 * @param error What made it end, for `backendUnreachable` and `connectionFailed`
	 */
	end: [reason: SessionEndReason, error: MogomogoError | undefined];
	[event: string]: unknown[];
}

interface KeepAliveOptions {
	/**
	 * Milliseconds between keep-alives. Keep it well below `sessionTimeout` of the backend.
	 * @default 20_000
	 */
	keepAliveInterval?: number | undefined;
	/**
	 * Milliseconds of failing keep-alives after which the session ends with `backendUnreachable`.
	 * Match it with `sessionTimeout` of the backend.
	 * @default 3 * keepAliveInterval
	 */
	backendUnreachableTimeout?: number | undefined;
}

/**
 * A session is used once: it starts with `start()` and ends with `stop()` or by itself (see {@link SessionEndReason}).
 * When it ends, it releases everything it holds (the connection, timers, the input device, ...),
 * so start a new session to go on: nothing of the old one is carried over.
 */
abstract class Session<TEvents extends SessionEvents> extends Emitter<TEvents> {
	readonly #keepAlive: () => Promise<KeepAliveResult>;
	readonly #backendUnreachableTimeout: number;
	#timer: ReturnType<typeof setInterval> | null = null;
	#tappersCount = 0;
	#ended = false;
	#backendReachable = true;
	/** `Date.now()` when the backend last answered a keep-alive */
	#lastReachedAt = Date.now();

	constructor({
		keepAlive,
		keepAliveInterval = DEFAULT_KEEP_ALIVE_INTERVAL,
		backendUnreachableTimeout = keepAliveInterval * 3,
	}: {
		keepAlive: () => Promise<KeepAliveResult>;
	} & KeepAliveOptions) {
		super();
		this.#keepAlive = keepAlive;
		this.#backendUnreachableTimeout = backendUnreachableTimeout;
		this.#timer = setInterval(() => void this.refresh(), keepAliveInterval);
	}

	/** The number of active tappers (including yourself when tapping) */
	get tappersCount(): number {
		return this.#tappersCount;
	}

	/** Whether the session has ended */
	get ended(): boolean {
		return this.#ended;
	}

	/** Whether the backend answered the last keep-alive */
	get backendReachable(): boolean {
		return this.#backendReachable;
	}

	/**
	 * Keep the session alive now and update {@link tappersCount}. Called periodically by itself.
	 * Never rejects: a failure is retried on the next tick, and ends the session when it goes on too long.
	 */
	async refresh(): Promise<void> {
		if (this.#ended) return;
		let result: KeepAliveResult;
		try {
			result = await TransportError.call("keepAlive", this.#keepAlive);
		} catch (error) {
			if (this.#ended) return;
			this.#setBackendReachable(false, error as TransportError);
			if (Date.now() - this.#lastReachedAt >= this.#backendUnreachableTimeout)
				await this.endQuietly("backendUnreachable", error as TransportError);
			return;
		}
		if (this.#ended) return;
		this.#lastReachedAt = Date.now();
		this.#setBackendReachable(true);
		if (!result.isActive) {
			await this.endQuietly(result.reason === "replaced" ? "replaced" : "sessionLost");
			return;
		}
		if (result.tappersCount !== this.#tappersCount) {
			this.#tappersCount = result.tappersCount;
			this.emit("tappersCount", result.tappersCount);
		}
	}

	#setBackendReachable(reachable: boolean, error?: TransportError): void {
		if (reachable === this.#backendReachable) return;
		this.#backendReachable = reachable;
		this.emit("backendReachable", reachable, error);
	}

	/**
	 * Stop the session
	 *
	 * Everything in the browser is released even when it rejects.
	 * @throws {@link TransportError} When telling the backend fails (the backend times the session out then)
	 */
	async stop(): Promise<void> {
		await this.end("stopped");
	}

	protected async end(reason: SessionEndReason, error?: MogomogoError): Promise<void> {
		if (this.#ended) return;
		this.#ended = true;
		if (this.#timer !== null) clearInterval(this.#timer);
		this.#timer = null;
		try {
			await this.close(reason);
		} finally {
			this.emit("end", reason, error);
			this.removeAllListeners();
		}
	}

	/**
	 * End the session by itself. Telling the backend may fail here (e.g. offline),
	 * which is fine: the session has been released, and the backend times it out.
	 */
	protected async endQuietly(reason: SessionEndReason, error?: MogomogoError): Promise<void> {
		await this.end(reason, error).catch(() => {});
	}

	/**
	 * Release everything of the session. Release what is in the browser first and tell the backend last,
	 * so that nothing is left even when the backend cannot be reached.
	 */
	protected abstract close(reason: SessionEndReason): Promise<void>;
}

export interface MutteringSessionOptions extends KeepAliveOptions {
	transport: MutteringTransport;
	/**
	 * How the audio is captured and encoded
	 * @default AUDIO_PROFILES.music
	 */
	profile?: AudioProfile | undefined;
	/** Overrides the bitrate of {@link profile} (bits per second) */
	maxBitrate?: number | undefined;
	/** `MediaDeviceInfo.deviceId` of the input device. Ignored when {@link stream} is given. */
	deviceId?: string | undefined;
	/**
	 * Capture the default device when {@link deviceId} is not available (unplugged, ...).
	 * {@link MutteringSession.unavailableDeviceId} tells it happened.
	 * @default false
	 */
	fallbackToDefaultDevice?: boolean | undefined;
	/**
	 * Emit `reminder` every this milliseconds while muttering, e.g. to remind the user that they are still on air.
	 * `undefined` or `0` turns it off. See {@link MutteringSession.setReminderInterval}.
	 */
	reminderInterval?: number | undefined;
	/** Publish this stream instead of capturing one with {@link profile} */
	stream?: MediaStream | undefined;
	/**
	 * Which channels of the input are sent. See {@link ChannelMode}.
	 * @default "stereo"
	 */
	channelMode?: ChannelMode | undefined;
	/** Creates the `AudioContext` used for the channel modes other than `stereo` */
	createAudioContext?: (() => AudioContext) | undefined;
	rtcConfiguration?: RTCConfiguration | undefined;
	connectionTimeout?: number | undefined;
	signal?: AbortSignal | undefined;
	mediaDevices?: MediaDevices | undefined;
}

/**
 * Muttering with everything around it: capturing the input device, keep-alive and the number of tappers
 *
 * @example
 * const session = await MutteringSession.start({ transport });
 * session.on("tappersCount", (count) => render(count));
 * session.on("end", (reason) => render(reason));
 */
export interface MutteringSessionEvents extends SessionEvents {
	/** Emitted every `reminderInterval` while muttering, with the milliseconds since the start */
	reminder: [elapsed: number];
	/**
	 * The input device stopped giving audio (unplugged, the permission revoked, ...).
	 * The session goes on sending silence: switch the device with {@link MutteringSession.switchInputDevice},
	 * or stop the session.
	 * @param deviceId The device which ended (`undefined`: the default device or the given stream)
	 */
	inputEnded: [deviceId: string | undefined];
}

export class MutteringSession extends Session<MutteringSessionEvents> {
	readonly #mutterer: Mutterer;
	readonly #profile: AudioProfile;
	readonly #mediaDevices: MediaDevices | undefined;
	readonly #ownsStream: boolean;
	readonly #createAudioContext: (() => AudioContext) | undefined;
	readonly mogomogoSessionId: string;
	/** `Date.now()` when muttering started */
	readonly startedAt: number = Date.now();
	/** The requested input device which was not available, when it fell back to the default device */
	readonly unavailableDeviceId: string | undefined;
	#deviceId: string | undefined;
	#reminderInterval: number | undefined;
	#reminderTimer: ReturnType<typeof setTimeout> | null = null;
	/** The stream from the input device (or the given one), before {@link ChannelMode} is applied */
	#input: MediaStream;
	#routing: ChannelRouting;
	/** Serializes the changes of the input and the channel mode */
	#change: Promise<unknown> = Promise.resolve();
	/** Unsubscribes from the input and the connection */
	readonly #unsubscribers = new Set<() => void>();
	#unwatchInput: () => void = () => {};

	private constructor(opts: {
		mutterer: Mutterer;
		transport: MutteringTransport;
		profile: AudioProfile;
		mediaDevices: MediaDevices | undefined;
		ownsStream: boolean;
		mogomogoSessionId: string;
		deviceId: string | undefined;
		keepAliveInterval: number | undefined;
		backendUnreachableTimeout: number | undefined;
		input: MediaStream;
		routing: ChannelRouting;
		createAudioContext: (() => AudioContext) | undefined;
		unavailableDeviceId: string | undefined;
		reminderInterval: number | undefined;
	}) {
		super({
			keepAlive: () => opts.transport.keepAlive({ mogomogoSessionId: opts.mogomogoSessionId }),
			keepAliveInterval: opts.keepAliveInterval,
			backendUnreachableTimeout: opts.backendUnreachableTimeout,
		});
		this.#mutterer = opts.mutterer;
		this.#profile = opts.profile;
		this.#mediaDevices = opts.mediaDevices;
		this.#ownsStream = opts.ownsStream;
		this.mogomogoSessionId = opts.mogomogoSessionId;
		this.#deviceId = opts.deviceId;
		this.#input = opts.input;
		this.#routing = opts.routing;
		this.#createAudioContext = opts.createAudioContext;
		this.unavailableDeviceId = opts.unavailableDeviceId;
		this.setReminderInterval(opts.reminderInterval);
		this.#watchInput(opts.input);

		this.#unsubscribers.add(
			this.#mutterer.onConnectionStateChange((state) => {
				if (state === "failed")
					void this.endQuietly(
						"connectionFailed",
						new WebRtcError("Peer connection failed", { reason: "connectionFailed" }),
					);
			}),
		);
	}

	/** Emit `inputEnded` when a track of the input ends by itself (`stop()` does not fire `ended`) */
	#watchInput(input: MediaStream): void {
		this.#unwatchInput();
		const tracks = input.getAudioTracks();
		const onEnded = () => {
			if (!this.ended) this.emit("inputEnded", this.#deviceId);
		};
		for (const track of tracks) track.addEventListener("ended", onEnded);
		this.#unwatchInput = () => {
			for (const track of tracks) track.removeEventListener("ended", onEnded);
		};
	}

	/**
	 * Start muttering
	 *
	 * Nothing is left behind when it fails: the captured input is released and the backend is told to stop.
	 * @throws {@link MediaInputError} When the input device cannot be used
	 * @throws {@link WebRtcError} When the connection cannot be established
	 * @throws {@link TransportError} When the transport fails
	 * @throws `AbortError` When {@link MutteringSessionOptions.signal} is aborted while starting
	 */
	static async start({
		transport,
		profile: baseProfile = AUDIO_PROFILES.music,
		maxBitrate,
		deviceId: requestedDeviceId,
		fallbackToDefaultDevice = false,
		reminderInterval,
		stream: givenStream,
		channelMode = "stereo",
		createAudioContext,
		rtcConfiguration = DEFAULT_RTC_CONFIGURATION,
		connectionTimeout,
		keepAliveInterval,
		backendUnreachableTimeout,
		signal,
		mediaDevices,
	}: MutteringSessionOptions): Promise<MutteringSession> {
		signal?.throwIfAborted();
		const profile =
			maxBitrate === undefined ? baseProfile : withMaxBitrate(baseProfile, maxBitrate);
		let deviceId = requestedDeviceId;
		let unavailableDeviceId: string | undefined;
		const capture = () =>
			getAudioStream({ profile, deviceId, ...(mediaDevices ? { mediaDevices } : {}) });
		let input = givenStream;
		if (!input) {
			try {
				input = await capture();
			} catch (error) {
				if (!fallbackToDefaultDevice || deviceId === undefined || !isDeviceUnavailableError(error))
					throw error;
				unavailableDeviceId = deviceId;
				deviceId = undefined;
				input = await capture();
			}
		}

		let mogomogoSessionId: string | undefined;
		let routing: ChannelRouting | undefined;
		let mutterer: Mutterer;
		try {
			routing = await routeChannels(input, channelMode, { createAudioContext });
			mutterer = await Mutterer.start({
				stream: routing.stream,
				profile,
				rtcConfiguration,
				connectionTimeout,
				signaling: {
					startMuttering: async (request) => {
						const response = await transport.start(request);
						mogomogoSessionId = response.mogomogoSessionId;
						return { sessionDescription: response.sessionDescription };
					},
					stopMuttering: async (request) => {
						if (mogomogoSessionId !== undefined)
							await transport.stop({ mogomogoSessionId, ...request });
					},
				},
			});
		} catch (error) {
			await routing?.close();
			if (!givenStream) for (const track of input.getTracks()) track.stop();
			// Best effort: otherwise the backend times it out
			if (mogomogoSessionId !== undefined)
				await transport.stop({ mogomogoSessionId }).catch(() => {});
			throw error;
		}

		const session = new MutteringSession({
			mutterer,
			transport,
			profile,
			mediaDevices,
			ownsStream: !givenStream,
			mogomogoSessionId: mogomogoSessionId!,
			deviceId: givenStream ? undefined : deviceId,
			keepAliveInterval,
			backendUnreachableTimeout,
			input,
			routing,
			createAudioContext,
			unavailableDeviceId,
			reminderInterval,
		});
		if (signal?.aborted) {
			await session.stop().catch(() => {});
			throw signal.reason ?? abortError();
		}
		void session.refresh();
		return session;
	}

	/** The published stream */
	get stream(): MediaStream {
		return this.#mutterer.stream;
	}

	/** Milliseconds between `reminder`s (`undefined`: off) */
	get reminderInterval(): number | undefined {
		return this.#reminderInterval;
	}

	/**
	 * Change the interval of `reminder` (`undefined` or `0`: off).
	 * The reminders keep counting from {@link startedAt}: with 15 minutes, they come at 15, 30, 45, ... minutes.
	 */
	setReminderInterval(interval: number | undefined): void {
		if (this.#reminderTimer !== null) clearTimeout(this.#reminderTimer);
		this.#reminderTimer = null;
		this.#reminderInterval = interval !== undefined && interval > 0 ? interval : undefined;
		if (this.#reminderInterval !== undefined && !this.ended) this.#scheduleReminder();
	}

	#scheduleReminder(): void {
		const interval = this.#reminderInterval!;
		const elapsed = Date.now() - this.startedAt;
		const next = (Math.floor(elapsed / interval) + 1) * interval;
		this.#reminderTimer = setTimeout(() => {
			this.#reminderTimer = null;
			if (this.ended) return;
			// Timers of background tabs can be late. Tell the actual time and keep the schedule.
			this.emit("reminder", Date.now() - this.startedAt);
			this.#scheduleReminder();
		}, next - elapsed);
	}

	/** Which channels of the input are sent */
	get channelMode(): ChannelMode {
		return this.#routing.mode;
	}

	/**
	 * The number of channels of the input.
	 * When it is 1 (a mono microphone), every {@link ChannelMode} sends the same sound.
	 */
	get inputChannelCount(): number {
		return this.#routing.inputChannelCount;
	}

	/** `MediaDeviceInfo.deviceId` of the input device (`undefined`: the default device) */
	get deviceId(): string | undefined {
		return this.#deviceId;
	}

	get peerConnection(): RTCPeerConnection {
		return this.#mutterer.peerConnection;
	}

	/**
	 * Switch the input device without interrupting the tappers
	 * @throws {@link MediaInputError} When the device cannot be used (the current one stays)
	 * @throws `AbortError` When the session ends while switching
	 */
	async switchInputDevice(deviceId: string | undefined): Promise<void> {
		await this.#serialize(async () => {
			if (!this.#ownsStream)
				throw new TypeError("The input device cannot be switched for a given stream");
			const input = await getAudioStream({
				profile: this.#profile,
				deviceId,
				...(this.#mediaDevices ? { mediaDevices: this.#mediaDevices } : {}),
			});
			try {
				await this.#replace(input, this.#routing.mode, deviceId);
			} catch (error) {
				for (const track of input.getTracks()) track.stop();
				throw error;
			}
		});
	}

	/**
	 * Change which channels of the input are sent, without interrupting the tappers
	 * @throws {@link MediaInputError} (`processingFailed`) When Web Audio fails (the current mode stays)
	 * @throws `AbortError` When the session ends while changing
	 */
	async setChannelMode(mode: ChannelMode): Promise<void> {
		await this.#serialize(async () => {
			if (mode === this.#routing.mode) return;
			await this.#replace(this.#input, mode, this.#deviceId);
		});
	}

	/**
	 * Send {@link input} in {@link mode} instead.
	 * Either everything is replaced, or nothing is (and what was made for the new one is released).
	 */
	async #replace(
		input: MediaStream,
		mode: ChannelMode,
		deviceId: string | undefined,
	): Promise<void> {
		this.#throwIfEnded();
		const routing = await routeChannels(input, mode, {
			createAudioContext: this.#createAudioContext,
		});
		try {
			this.#throwIfEnded();
			await WebRtcError.negotiate("Replacing the tracks", () =>
				this.#mutterer.replaceStream(routing.stream),
			);
			this.#throwIfEnded();
		} catch (error) {
			await routing.close();
			throw error;
		}
		const previousInput = this.#input;
		const previousRouting = this.#routing;
		this.#input = input;
		this.#routing = routing;
		this.#deviceId = deviceId;
		if (previousInput !== input) this.#watchInput(input);
		await previousRouting.close();
		if (this.#ownsStream && previousInput !== input)
			for (const track of previousInput.getTracks()) track.stop();
	}

	/** A change still running when the session ends gives up, so that it does not keep a device open */
	#throwIfEnded(): void {
		if (this.ended) throw abortError();
	}

	#serialize<T>(change: () => Promise<T>): Promise<T> {
		const result = this.#change.then(change);
		this.#change = result.catch(() => {});
		return result;
	}

	protected async close(): Promise<void> {
		this.setReminderInterval(undefined);
		this.#unwatchInput();
		for (const unsubscribe of this.#unsubscribers) unsubscribe();
		this.#unsubscribers.clear();
		// Closes the connection at once, then tells the backend (awaited last)
		const stopping = this.#mutterer.stop({ stopTracks: false });
		// Not waiting for a change in progress (it may wait for a permission prompt): it gives up by itself
		await this.#routing.close();
		if (this.#ownsStream) for (const track of this.#input.getTracks()) track.stop();
		await stopping;
	}
}

interface TappingSessionEvents extends SessionEvents {
	/**
	 * Whether the browser blocked the playback (autoplay policy).
	 * Call `resume()` from a user gesture (e.g. a click) when it is `true`.
	 */
	playbackBlocked: [blocked: boolean];
}

export interface TappingSessionOptions extends KeepAliveOptions {
	transport: TappingTransport;
	/**
	 * Opus parameters put in our answer
	 * @default { stereo: true }
	 */
	opus?: OpusParameters | undefined;
	/** @default 1 */
	volume?: number | undefined;
	/**
	 * Creates the element which plays the stream
	 * @default () => new Audio()
	 */
	createMediaElement?: (() => HTMLMediaElement) | undefined;
	rtcConfiguration?: RTCConfiguration | undefined;
	jitterBufferTarget?: number | undefined;
	connectionTimeout?: number | undefined;
	signal?: AbortSignal | undefined;
}

/**
 * Tapping with everything around it: playback, volume, autoplay policy, keep-alive and the number of tappers
 *
 * @example
 * const session = await TappingSession.start({ transport });
 * session.on("playbackBlocked", (blocked) => showPlayButton(blocked));
 * session.volume = 0.5;
 */
export class TappingSession extends Session<TappingSessionEvents> {
	readonly #tapper: Tapper;
	readonly #mediaElement: HTMLMediaElement;
	readonly mogomogoSessionId: string;
	#playbackBlocked = false;
	readonly #unsubscribeConnectionState: () => void;

	private constructor(opts: {
		tapper: Tapper;
		mediaElement: HTMLMediaElement;
		mogomogoSessionId: string;
		transport: TappingTransport;
		keepAliveInterval: number | undefined;
		backendUnreachableTimeout: number | undefined;
	}) {
		super({
			keepAlive: () => opts.transport.keepAlive({ mogomogoSessionId: opts.mogomogoSessionId }),
			keepAliveInterval: opts.keepAliveInterval,
			backendUnreachableTimeout: opts.backendUnreachableTimeout,
		});
		this.#tapper = opts.tapper;
		this.#mediaElement = opts.mediaElement;
		this.mogomogoSessionId = opts.mogomogoSessionId;

		this.#unsubscribeConnectionState = this.#tapper.onConnectionStateChange((state) => {
			if (state === "failed")
				void this.endQuietly(
					"connectionFailed",
					new WebRtcError("Peer connection failed", { reason: "connectionFailed" }),
				);
		});
	}

	/**
	 * Start tapping and playing
	 *
	 * Nothing is left behind when it fails: the connection is closed and the backend is told to stop.
	 * @throws {@link WebRtcError} When the connection cannot be established
	 * @throws {@link TransportError} When the transport fails
	 * @throws `AbortError` When {@link TappingSessionOptions.signal} is aborted while starting
	 */
	static async start({
		transport,
		opus = { stereo: true },
		volume = 1,
		createMediaElement = () => new Audio(),
		rtcConfiguration = DEFAULT_RTC_CONFIGURATION,
		jitterBufferTarget,
		connectionTimeout,
		keepAliveInterval,
		backendUnreachableTimeout,
		signal,
	}: TappingSessionOptions): Promise<TappingSession> {
		signal?.throwIfAborted();
		let mogomogoSessionId: string | undefined;
		let tapper: Tapper;
		try {
			tapper = await Tapper.start({
				opus,
				rtcConfiguration,
				jitterBufferTarget,
				connectionTimeout,
				signaling: {
					startTapping: async () => {
						const { mogomogoSessionId: id, ...response } = await transport.start();
						mogomogoSessionId = id;
						return response;
					},
					renegotiate: async ({ sessionDescription }) => {
						await transport.renegotiate({
							mogomogoSessionId: mogomogoSessionId!,
							sessionDescription,
						});
					},
					stopTapping: async (request) => {
						if (mogomogoSessionId !== undefined)
							await transport.stop({ mogomogoSessionId, ...request });
					},
				},
			});
		} catch (error) {
			// Best effort: otherwise the backend times it out
			if (mogomogoSessionId !== undefined)
				await transport.stop({ mogomogoSessionId }).catch(() => {});
			throw error;
		}

		const mediaElement = createMediaElement();
		mediaElement.srcObject = tapper.stream;
		mediaElement.volume = volume;

		const session = new TappingSession({
			tapper,
			mediaElement,
			mogomogoSessionId: mogomogoSessionId!,
			transport,
			keepAliveInterval,
			backendUnreachableTimeout,
		});
		if (signal?.aborted) {
			await session.stop().catch(() => {});
			throw signal.reason ?? abortError();
		}
		await session.resume();
		void session.refresh();
		return session;
	}

	/** The stream of the mutterer */
	get stream(): MediaStream {
		return this.#tapper.stream;
	}

	get peerConnection(): RTCPeerConnection {
		return this.#tapper.peerConnection;
	}

	/** The element playing the stream */
	get mediaElement(): HTMLMediaElement {
		return this.#mediaElement;
	}

	get volume(): number {
		return this.#mediaElement.volume;
	}

	set volume(volume: number) {
		this.#mediaElement.volume = Math.min(Math.max(volume, 0), 1);
	}

	/** Whether the browser blocked the playback (autoplay policy). See {@link resume}. */
	get playbackBlocked(): boolean {
		return this.#playbackBlocked;
	}

	/**
	 * (Re)start the playback. Call this from a user gesture when {@link playbackBlocked} is `true`.
	 * @returns Whether it is playing
	 */
	async resume(): Promise<boolean> {
		if (this.ended) return false;
		let blocked = false;
		try {
			await this.#mediaElement.play();
		} catch {
			blocked = true;
		}
		if (blocked !== this.#playbackBlocked) {
			this.#playbackBlocked = blocked;
			this.emit("playbackBlocked", blocked);
		}
		return !blocked;
	}

	protected async close(): Promise<void> {
		this.#unsubscribeConnectionState();
		this.#mediaElement.pause();
		this.#mediaElement.srcObject = null;
		// Closes the connection at once, then tells the backend
		await this.#tapper.stop();
	}
}
