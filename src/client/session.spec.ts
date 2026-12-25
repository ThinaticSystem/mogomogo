import type { MutteringTransport, TappingTransport } from "./session.ts";

import { beforeAll, suite, test, vi } from "vitest";

import { MogomogoError } from "../error.ts";
import {
	FakeAudioContext,
	FakeMediaElement,
	FakePeerConnection,
	fakeMediaDevices,
	installFakeWebRtc,
} from "../util/test/fake-webrtc.ts";
import { FakeMediaStream, FakeMediaStreamTrack } from "../util/test/fake-webrtc.ts";
import { getAudioStream, isAudioInputPermitted, listAudioInputDevices } from "./audio.ts";
import { AUDIO_PROFILES } from "./audio.ts";
import { MediaInputError, TransportError, WebRtcError } from "./error.ts";
import { isVolumeAdjustable, MutteringSession, TappingSession } from "./session.ts";

beforeAll(() => {
	installFakeWebRtc();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const mutteringTransport = () => {
	const state = { isActive: true, tappersCount: 0 };
	const transport = {
		start: vi.fn<MutteringTransport["start"]>(async ({ sessionDescription }) => ({
			mogomogoSessionId: "mutterer-1",
			sessionDescription: { type: "answer", sdp: sessionDescription.sdp },
		})),
		keepAlive: vi.fn<MutteringTransport["keepAlive"]>(async () =>
			state.isActive ? { isActive: true, tappersCount: state.tappersCount } : { isActive: false },
		),
		stop: vi.fn<MutteringTransport["stop"]>(async () => {}),
	} satisfies MutteringTransport;
	return { transport, state };
};

const tappingTransport = () => {
	const state = { isActive: true, tappersCount: 1 };
	const transport = {
		start: vi.fn<TappingTransport["start"]>(async () => ({
			mogomogoSessionId: "tapper-1",
			tracks: [{ mid: "0" }],
			requiresImmediateRenegotiation: true,
			sessionDescription: { type: "offer", sdp: "v=0\r\n" },
		})),
		renegotiate: vi.fn<TappingTransport["renegotiate"]>(async () => {}),
		keepAlive: vi.fn<TappingTransport["keepAlive"]>(async () =>
			state.isActive ? { isActive: true, tappersCount: state.tappersCount } : { isActive: false },
		),
		stop: vi.fn<TappingTransport["stop"]>(async () => {}),
	} satisfies TappingTransport;
	return { transport, state };
};

suite("MutteringSession", () => {
	test("publishes the input device with the music profile and follows the tappers", async ({
		expect,
	}) => {
		const { transport, state } = mutteringTransport();
		const session = await MutteringSession.start({
			transport,
			mediaDevices: fakeMediaDevices(),
			maxBitrate: 128_000,
			keepAliveInterval: 10,
		});
		const counts: number[] = [];
		session.on("tappersCount", (count) => counts.push(count));

		expect(session.mogomogoSessionId).toBe("mutterer-1");
		expect(transport.start.mock.calls[0]![0].tracks).toEqual([
			{ trackName: session.stream.getTracks()[0]!.id, mid: "0" },
		]);
		expect(session.stream.getTracks()[0]!.contentHint).toBe("music");
		// The answer is munged for music
		expect(
			(session.peerConnection as unknown as FakePeerConnection).remoteDescription?.sdp,
		).toContain("stereo=1;sprop-stereo=1;maxaveragebitrate=128000;usedtx=0");

		state.tappersCount = 2;
		await sleep(30);
		expect(session.tappersCount).toBe(2);
		expect(counts).toEqual([2]);

		const ended = new Promise((resolve) => session.on("end", resolve));
		state.isActive = false;
		expect(await ended).toBe("sessionLost");
		expect((session.stream.getTracks()[0] as unknown as { stopped: boolean }).stopped).toBe(true);
	});

	test("stops", async ({ expect }) => {
		const { transport } = mutteringTransport();
		const session = await MutteringSession.start({ transport, mediaDevices: fakeMediaDevices() });
		const reasons: string[] = [];
		session.on("end", (reason) => reasons.push(reason));

		await session.stop();
		await session.stop();

		expect(transport.stop).toHaveBeenCalledOnce();
		expect(transport.stop.mock.calls[0]![0].mogomogoSessionId).toBe("mutterer-1");
		expect(reasons).toEqual(["stopped"]);
		expect(session.ended).toBe(true);
	});

	test("ends when the connection fails, if told not to reconnect", async ({ expect }) => {
		const { transport } = mutteringTransport();
		const session = await MutteringSession.start({
			transport,
			mediaDevices: fakeMediaDevices(),
			reconnect: false,
		});
		const ended = new Promise((resolve) => session.on("end", resolve));
		(session.peerConnection as unknown as FakePeerConnection).setConnectionState("failed");
		expect(await ended).toBe("connectionFailed");
	});

	test("sends the channels picked by the channel mode and changes them on the fly", async ({
		expect,
	}) => {
		const { transport } = mutteringTransport();
		const contexts: FakeAudioContext[] = [];
		const session = await MutteringSession.start({
			transport,
			mediaDevices: fakeMediaDevices(),
			channelMode: "left",
			createAudioContext: () => {
				const context = new FakeAudioContext();
				contexts.push(context);
				return context as unknown as AudioContext;
			},
		});
		const sender = () =>
			(
				(session.peerConnection as unknown as FakePeerConnection).transceivers[0] as {
					sender: { track: unknown };
				}
			).sender;

		expect(session.channelMode).toBe("left");
		expect(session.inputChannelCount).toBe(2);
		const left = session.stream.getTracks()[0];
		expect(sender().track).toBe(left);
		expect(contexts).toHaveLength(1);

		// The same track keeps being sent: the change is a crossfade inside the audio processing
		await session.setChannelMode("stereo");
		expect(session.channelMode).toBe("stereo");
		expect(sender().track).toBe(left);
		expect(contexts).toHaveLength(1);
		expect(contexts[0]!.state).toBe("running");

		// Switching the device keeps the channel mode
		await session.setChannelMode("right");
		await session.switchInputDevice("mic");
		expect(session.channelMode).toBe("right");
		expect(contexts).toHaveLength(2);
		expect(contexts[0]!.state).toBe("closed");
		expect(sender().track).not.toBe(left);

		await session.stop();
		expect(contexts[1]!.state).toBe("closed");
		expect((session.stream.getTracks()[0] as unknown as { stopped: boolean }).stopped).toBe(true);
	});

	test("sends a mono input as is whatever the channel mode", async ({ expect }) => {
		const { transport } = mutteringTransport();
		const createAudioContext = vi.fn(() => new FakeAudioContext() as unknown as AudioContext);
		const session = await MutteringSession.start({
			transport,
			mediaDevices: fakeMediaDevices({ channelCount: 1 }),
			channelMode: "right",
			createAudioContext,
		});
		expect(session.inputChannelCount).toBe(1);
		await session.setChannelMode("mono");
		expect(createAudioContext).not.toHaveBeenCalled();
		await session.stop();
	});

	test("lists the input devices", async ({ expect }) => {
		expect(await listAudioInputDevices({ mediaDevices: fakeMediaDevices() })).toEqual([
			{ kind: "audioinput", deviceId: "mic", label: "Mic mic" },
		]);
	});

	test("asks for the permission to list the input devices with their labels", async ({
		expect,
	}) => {
		const mediaDevices = fakeMediaDevices({ permitted: false });
		const hidden = await listAudioInputDevices({ mediaDevices });
		expect(isAudioInputPermitted(hidden)).toBe(false);
		expect(mediaDevices.state.requests).toEqual([]);

		const devices = await listAudioInputDevices({ mediaDevices, requestPermission: true });
		expect(isAudioInputPermitted(devices)).toBe(true);
		expect(devices.map(({ deviceId }) => deviceId)).toEqual(["mic"]);
		expect(mediaDevices.state.requests).toHaveLength(1);

		await listAudioInputDevices({ mediaDevices, requestPermission: true });
		expect(mediaDevices.state.requests).toHaveLength(1);
	});

	test("falls back to the default device when the requested one is gone", async ({ expect }) => {
		const { transport } = mutteringTransport();
		await expect(
			MutteringSession.start({ transport, mediaDevices: fakeMediaDevices(), deviceId: "gone" }),
		).rejects.toThrow("No such device");

		const session = await MutteringSession.start({
			transport,
			mediaDevices: fakeMediaDevices(),
			deviceId: "gone",
			fallbackToDefaultDevice: true,
		});
		expect(session.unavailableDeviceId).toBe("gone");
		expect(session.deviceId).toBeUndefined();
		await session.stop();

		const present = await MutteringSession.start({
			transport,
			mediaDevices: fakeMediaDevices(),
			deviceId: "mic",
			fallbackToDefaultDevice: true,
		});
		expect(present.unavailableDeviceId).toBeUndefined();
		expect(present.deviceId).toBe("mic");
		await present.stop();
	});

	test("reminds at every interval from the start, also when a timer comes late", async ({
		expect,
	}) => {
		vi.useFakeTimers();
		try {
			const { transport } = mutteringTransport();
			const session = await MutteringSession.start({
				transport,
				mediaDevices: fakeMediaDevices(),
				reminderInterval: 60_000,
				keepAliveInterval: 3_600_000,
			});
			const reminders: number[] = [];
			session.on("reminder", (elapsed) => reminders.push(elapsed));

			await vi.advanceTimersByTimeAsync(59_000);
			expect(reminders).toEqual([]);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(reminders).toEqual([60_000]);

			// Changing the interval keeps counting from the start
			session.setReminderInterval(150_000);
			await vi.advanceTimersByTimeAsync(90_000);
			expect(reminders).toEqual([60_000, 150_000]);

			session.setReminderInterval(undefined);
			await vi.advanceTimersByTimeAsync(600_000);
			expect(reminders).toHaveLength(2);

			session.setReminderInterval(60_000);
			await session.stop();
			await vi.advanceTimersByTimeAsync(600_000);
			expect(reminders).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

suite("TappingSession", () => {
	test("plays the stream of the mutterer and follows the tappers", async ({ expect }) => {
		const { transport, state } = tappingTransport();
		const element = new FakeMediaElement();
		const session = await TappingSession.start({
			transport,
			volume: 0.5,
			keepAliveInterval: 10,
			createMediaElement: () => element as unknown as HTMLMediaElement,
		});

		expect(transport.renegotiate).toHaveBeenCalledWith({
			mogomogoSessionId: "tapper-1",
			sessionDescription: expect.objectContaining({ type: "answer" }),
		});
		// Our answer asks for stereo
		expect(transport.renegotiate.mock.calls[0]![0].sessionDescription.sdp).toContain("stereo=1");
		expect(element.srcObject).toBe(session.stream);
		expect(element.paused).toBe(false);
		expect(session.volume).toBe(0.5);
		await sleep(5);
		expect(session.tappersCount).toBe(1);

		session.volume = 2;
		expect(element.volume).toBe(1);

		const ended = new Promise((resolve) => session.on("end", resolve));
		state.isActive = false;
		expect(await ended).toBe("sessionLost");
		expect(element.paused).toBe(true);
		expect(element.srcObject).toBeNull();
	});

	test("waits for a user gesture when the autoplay is blocked", async ({ expect }) => {
		const { transport } = tappingTransport();
		const element = Object.assign(new FakeMediaElement(), { blockAutoplay: true });
		const session = await TappingSession.start({
			transport,
			createMediaElement: () => element as unknown as HTMLMediaElement,
		});
		const changes: boolean[] = [];
		session.on("playbackBlocked", (blocked) => changes.push(blocked));

		expect(session.playbackBlocked).toBe(true);
		element.blockAutoplay = false;
		expect(await session.resume()).toBe(true);
		expect(session.playbackBlocked).toBe(false);
		expect(changes).toEqual([false]);
		await session.stop();
	});

	test("does not leave a session behind when aborted while starting", async ({ expect }) => {
		const { transport } = tappingTransport();
		const controller = new AbortController();
		transport.renegotiate.mockImplementationOnce(async () => controller.abort());

		await expect(
			TappingSession.start({
				transport,
				signal: controller.signal,
				createMediaElement: () => new FakeMediaElement() as unknown as HTMLMediaElement,
			}),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(transport.stop).toHaveBeenCalledWith(
			expect.objectContaining({ mogomogoSessionId: "tapper-1" }),
		);
	});
});

suite("failures", () => {
	const mediaElement = () => new FakeMediaElement() as unknown as HTMLMediaElement;

	test("ends when the backend cannot be reached for a while, telling it on the way", async ({
		expect,
	}) => {
		vi.useFakeTimers();
		try {
			const { transport } = mutteringTransport();
			const session = await MutteringSession.start({
				transport,
				mediaDevices: fakeMediaDevices(),
				keepAliveInterval: 10_000,
				backendUnreachableTimeout: 30_000,
			});
			await vi.advanceTimersByTimeAsync(0);
			const reachable: boolean[] = [];
			const ended: unknown[][] = [];
			session.on("backendReachable", (value) => reachable.push(value));
			session.on("end", (...args) => ended.push(args));
			const offline = new TypeError("Failed to fetch");
			transport.keepAlive.mockRejectedValue(offline);
			transport.stop.mockRejectedValue(offline);

			await vi.advanceTimersByTimeAsync(10_000);
			expect(reachable).toEqual([false]);
			expect(session.backendReachable).toBe(false);

			// Back for a moment
			transport.keepAlive.mockResolvedValueOnce({ isActive: true, tappersCount: 0 });
			await vi.advanceTimersByTimeAsync(10_000);
			expect(reachable).toEqual([false, true]);

			// Counted from the last answer
			await vi.advanceTimersByTimeAsync(20_000);
			expect(ended).toEqual([]);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(ended).toHaveLength(1);
			const [reason, error] = ended[0]!;
			expect(reason).toBe("backendUnreachable");
			expect(error).toBeInstanceOf(TransportError);
			expect(error).toMatchObject({ operation: "keepAlive", cause: offline });
			// Released in the browser although the backend could not be told
			expect((session.peerConnection as unknown as FakePeerConnection).connectionState).toBe(
				"closed",
			);
		} finally {
			vi.useRealTimers();
		}
	});

	test("ends as replaced when the backend says so", async ({ expect }) => {
		const { transport } = mutteringTransport();
		const session = await MutteringSession.start({ transport, mediaDevices: fakeMediaDevices() });
		const ended = new Promise((resolve) => session.on("end", resolve));
		transport.keepAlive.mockResolvedValueOnce({ isActive: false, reason: "replaced" });
		await session.refresh();
		expect(await ended).toBe("replaced");
	});

	test("ends as rejected when the backend refuses to keep it", async ({ expect }) => {
		const { transport } = mutteringTransport();
		const session = await MutteringSession.start({ transport, mediaDevices: fakeMediaDevices() });
		const ended = new Promise((resolve) => session.on("end", resolve));
		transport.keepAlive.mockResolvedValueOnce({ isActive: false, reason: "rejected" });
		await session.refresh();
		expect(await ended).toBe("rejected");
		expect(transport.start).toHaveBeenCalledTimes(1);
	});

	test("tells when the input device ends by itself, and follows the switched one", async ({
		expect,
	}) => {
		const { transport } = mutteringTransport();
		const session = await MutteringSession.start({
			transport,
			mediaDevices: fakeMediaDevices({ devices: ["mic", "usb"], channelCount: 1 }),
			deviceId: "mic",
		});
		const ended: (string | undefined)[] = [];
		session.on("inputEnded", (deviceId) => ended.push(deviceId));
		const [first] = session.stream.getAudioTracks() as unknown as FakeMediaStreamTrack[];

		first!.endByItself();
		expect(ended).toEqual(["mic"]);

		await session.switchInputDevice("usb");
		first!.endByItself();
		expect(ended).toEqual(["mic"]);
		(session.stream.getAudioTracks()[0] as unknown as FakeMediaStreamTrack).endByItself();
		expect(ended).toEqual(["mic", "usb"]);

		// Stopping the session stops the track without `inputEnded`
		await session.switchInputDevice("mic");
		await session.stop();
		expect(ended).toEqual(["mic", "usb"]);
	});

	test("releases everything in the browser even when the backend cannot be told", async ({
		expect,
	}) => {
		const { transport } = mutteringTransport();
		const session = await MutteringSession.start({ transport, mediaDevices: fakeMediaDevices() });
		const [track] = session.stream.getAudioTracks() as unknown as FakeMediaStreamTrack[];
		const cause = new TypeError("Failed to fetch");
		transport.stop.mockRejectedValueOnce(cause);
		let ends = 0;
		session.on("end", () => ends++);

		const error = await session.stop().catch((error: unknown) => error);
		expect(error).toBeInstanceOf(TransportError);
		expect(error).toMatchObject({ operation: "stop", cause });
		expect(track!.stopped).toBe(true);
		expect((session.peerConnection as unknown as FakePeerConnection).connectionState).toBe(
			"closed",
		);
		expect(ends).toBe(1);
		expect(session.ended).toBe(true);
	});

	test("does not keep a device open when the session ends while switching to it", async ({
		expect,
	}) => {
		const { transport } = mutteringTransport();
		const devices = fakeMediaDevices({ devices: ["mic", "usb"] });
		let release!: () => void;
		const captured: FakeMediaStream[] = [];
		const slow = {
			...devices,
			getUserMedia: async (constraints: MediaStreamConstraints) => {
				const stream = (await devices.getUserMedia(constraints)) as unknown as FakeMediaStream;
				captured.push(stream);
				if (captured.length > 1) await new Promise<void>((resolve) => (release = resolve));
				return stream as unknown as MediaStream;
			},
		} as unknown as MediaDevices;
		const session = await MutteringSession.start({ transport, mediaDevices: slow });

		const switching = session.switchInputDevice("usb").catch((error: unknown) => error);
		await sleep(0);
		await session.stop();
		release();

		expect(await switching).toMatchObject({ name: "AbortError" });
		expect(captured[1]!.getTracks()[0]!.stopped).toBe(true);
	});

	test("removes the listeners when it ends", async ({ expect }) => {
		const { transport, state } = mutteringTransport();
		const session = await MutteringSession.start({ transport, mediaDevices: fakeMediaDevices() });
		const counts: number[] = [];
		session.on("tappersCount", (count) => counts.push(count));
		await session.stop();
		state.tappersCount = 3;
		await session.refresh();
		expect(counts).toEqual([]);
	});

	test("tells why the input cannot be used", async ({ expect }) => {
		const denied = {
			getUserMedia: async () => {
				throw Object.assign(new Error("Permission denied"), { name: "NotAllowedError" });
			},
			enumerateDevices: async () => [],
		} as unknown as MediaDevices;
		const error = await getAudioStream({
			profile: AUDIO_PROFILES.music,
			mediaDevices: denied,
		}).catch((error: unknown) => error);
		expect(error).toBeInstanceOf(MediaInputError);
		expect(error).toBeInstanceOf(MogomogoError);
		expect(error).toMatchObject({ code: "MEDIA_INPUT_ERROR", reason: "notAllowed" });

		// Out of a secure context, `navigator.mediaDevices` is `undefined`
		await expect(
			listAudioInputDevices({ mediaDevices: undefined as unknown as MediaDevices }),
		).rejects.toMatchObject({ reason: "notSupported" });
	});

	test("tells why the connection could not be made", async ({ expect }) => {
		const { transport } = mutteringTransport();
		FakePeerConnection.failures.neverConnect = true;
		try {
			const error = await MutteringSession.start({
				transport,
				mediaDevices: fakeMediaDevices(),
				connectionTimeout: 10,
			}).catch((error: unknown) => error);
			expect(error).toBeInstanceOf(WebRtcError);
			expect(error).toMatchObject({ code: "WEB_RTC_ERROR", reason: "connectionTimedOut" });
			expect(transport.stop).toHaveBeenCalledOnce();
		} finally {
			FakePeerConnection.failures.neverConnect = false;
		}

		const tapping = tappingTransport();
		FakePeerConnection.failures.dropTracks = true;
		try {
			await expect(
				TappingSession.start({
					transport: tapping.transport,
					connectionTimeout: 10,
					createMediaElement: mediaElement,
				}),
			).rejects.toMatchObject({ reason: "trackNotReceived" });
			expect(tapping.transport.stop).toHaveBeenCalledOnce();
		} finally {
			FakePeerConnection.failures.dropTracks = false;
		}
	});

	test("keeps the error of the transport in cause", async ({ expect }) => {
		const { transport } = tappingTransport();
		const cause = { code: "NOT_MOGOMOGOING" };
		transport.start.mockRejectedValueOnce(cause);
		const error = await TappingSession.start({ transport, createMediaElement: mediaElement }).catch(
			(error: unknown) => error,
		);
		expect(error).toBeInstanceOf(TransportError);
		expect(error).toMatchObject({ operation: "start", cause });
	});
});

suite("reconnection", () => {
	const mediaElement = () => new FakeMediaElement() as unknown as HTMLMediaElement;
	const pcOf = (session: { peerConnection: RTCPeerConnection }) =>
		session.peerConnection as unknown as FakePeerConnection;
	/** A new ID on the backend for each start, as a real backend gives */
	const numbered = (
		transport: { start: { mockImplementation: (implementation: never) => unknown } },
		make: (id: string, request: never) => unknown,
	) => {
		let n = 0;
		transport.start.mockImplementation((async (request: never) =>
			make(`session-${++n}`, request)) as never);
	};

	test("makes a new connection when it fails, replacing the session on the backend", async ({
		expect,
	}) => {
		const { transport } = mutteringTransport();
		numbered(transport, (id: string, request: { sessionDescription: { sdp: string } }) => ({
			mogomogoSessionId: id,
			sessionDescription: {
				type: "answer",
				sdp: request.sessionDescription.sdp,
			},
		}));
		const session = await MutteringSession.start({
			transport,
			mediaDevices: fakeMediaDevices(),
			createAudioContext: () => new FakeAudioContext() as unknown as AudioContext,
		});
		const events: string[] = [];
		session.on("reconnecting", () => events.push("reconnecting"));
		session.on("reconnected", () => events.push("reconnected"));
		session.on("end", (reason) => events.push(`end:${reason}`));
		const first = pcOf(session);
		const [track] = session.stream.getAudioTracks() as unknown as FakeMediaStreamTrack[];
		expect(session.mogomogoSessionId).toBe("session-1");

		first.setConnectionState("failed");
		await vi.waitFor(() => expect(events).toEqual(["reconnecting", "reconnected"]));

		expect(session.mogomogoSessionId).toBe("session-2");
		expect(pcOf(session)).not.toBe(first);
		expect(first.connectionState).toBe("closed");
		expect(track!.stopped).toBe(false);
		expect(transport.stop).toHaveBeenCalledWith({ mogomogoSessionId: "session-1" });

		// Keeps working on the new connection
		await session.setChannelMode("left");
		expect(session.channelMode).toBe("left");
		await session.stop();
		expect(transport.stop).toHaveBeenLastCalledWith({ mogomogoSessionId: "session-2" });
		expect(track!.stopped).toBe(true);
	});

	test("waits a little while disconnected, as it may recover by itself", async ({ expect }) => {
		vi.useFakeTimers();
		try {
			const { transport } = mutteringTransport();
			const session = await MutteringSession.start({
				transport,
				mediaDevices: fakeMediaDevices(),
				reconnectDelay: 3_000,
				keepAliveInterval: 3_600_000,
			});
			const reconnecting = vi.fn();
			session.on("reconnecting", reconnecting);
			const pc = pcOf(session);

			pc.setConnectionState("disconnected");
			await vi.advanceTimersByTimeAsync(2_000);
			pc.setConnectionState("connected");
			await vi.advanceTimersByTimeAsync(5_000);
			expect(reconnecting).not.toHaveBeenCalled();

			pc.setConnectionState("disconnected");
			await vi.advanceTimersByTimeAsync(3_000);
			expect(reconnecting).toHaveBeenCalledOnce();
			await session.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	test("retries while it cannot reach the backend, and gives up after a while", async ({
		expect,
	}) => {
		vi.useFakeTimers();
		try {
			const { transport } = tappingTransport();
			const session = await TappingSession.start({
				transport,
				createMediaElement: mediaElement,
				keepAliveInterval: 3_600_000,
				reconnectTimeout: 10_000,
			});
			const ended: unknown[][] = [];
			session.on("end", (...args) => ended.push(args));
			const offline = new TypeError("Failed to fetch");
			transport.start.mockRejectedValue(offline);
			transport.keepAlive.mockRejectedValue(offline);

			pcOf(session).setConnectionState("failed");
			await vi.advanceTimersByTimeAsync(8_000);
			// 1 + retries after 1, 2 and 4 seconds
			expect(transport.start).toHaveBeenCalledTimes(1 + 4);
			expect(ended).toEqual([]);

			await vi.advanceTimersByTimeAsync(8_000);
			expect(ended).toHaveLength(1);
			expect(ended[0]![0]).toBe("connectionFailed");
			expect(ended[0]![1]).toMatchObject({ code: "TRANSPORT_ERROR", operation: "start" });
		} finally {
			vi.useRealTimers();
		}
	});

	test("comes back as soon as it can reach the backend again", async ({ expect }) => {
		vi.useFakeTimers();
		try {
			const { transport } = tappingTransport();
			numbered(transport, (id: string) => ({
				mogomogoSessionId: id,
				tracks: [{ mid: "0" }],
				requiresImmediateRenegotiation: true,
				sessionDescription: { type: "offer", sdp: "v=0\r\n" },
			}));
			const session = await TappingSession.start({
				transport,
				createMediaElement: mediaElement,
				keepAliveInterval: 3_600_000,
			});
			const element = session.mediaElement as unknown as FakeMediaElement;
			const firstStream = session.stream;
			const reconnected = vi.fn();
			session.on("reconnected", reconnected);
			const offline = new TypeError("Failed to fetch");
			transport.start.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
			transport.keepAlive.mockRejectedValue(offline);

			pcOf(session).setConnectionState("failed");
			await vi.advanceTimersByTimeAsync(3_100);
			expect(reconnected).toHaveBeenCalledOnce();
			expect(session.mogomogoSessionId).toBe("session-2");
			expect(session.stream).not.toBe(firstStream);
			expect(element.srcObject).toBe(session.stream);
			// The failed tries made no session on the backend, and the first one is stopped
			expect(transport.stop).toHaveBeenCalledWith({ mogomogoSessionId: "session-1" });
			await session.stop();
		} finally {
			vi.useRealTimers();
		}
	});

	test("ends instead when the backend says there is nothing to tap any more", async ({
		expect,
	}) => {
		const { transport } = tappingTransport();
		const session = await TappingSession.start({ transport, createMediaElement: mediaElement });
		const ended = new Promise((resolve) => session.on("end", resolve));
		transport.start.mockRejectedValue({ code: "NOT_MOGOMOGOING" });
		transport.keepAlive.mockResolvedValue({ isActive: false });

		pcOf(session).setConnectionState("failed");
		expect(await ended).toBe("sessionLost");
		expect(transport.start).toHaveBeenCalledTimes(2);
	});

	test("taps again when the mutterer has started again elsewhere", async ({ expect }) => {
		const { transport } = tappingTransport();
		numbered(transport, (id: string) => ({
			mogomogoSessionId: id,
			tracks: [{ mid: "0" }],
			requiresImmediateRenegotiation: true,
			sessionDescription: { type: "offer", sdp: "v=0\r\n" },
		}));
		const session = await TappingSession.start({ transport, createMediaElement: mediaElement });
		const events: string[] = [];
		session.on("reconnected", () => events.push("reconnected"));
		session.on("end", (reason) => events.push(`end:${reason}`));

		transport.keepAlive.mockResolvedValueOnce({ isActive: false });
		await session.refresh();
		await vi.waitFor(() => expect(events).toEqual(["reconnected"]));
		expect(session.mogomogoSessionId).toBe("session-2");
		await session.stop();
	});

	test("does not tap again when the backend refuses to keep it", async ({ expect }) => {
		const { transport } = tappingTransport();
		const session = await TappingSession.start({ transport, createMediaElement: mediaElement });
		const ended = new Promise((resolve) => session.on("end", resolve));

		transport.keepAlive.mockResolvedValueOnce({ isActive: false, reason: "rejected" });
		await session.refresh();
		expect(await ended).toBe("rejected");
		expect(transport.start).toHaveBeenCalledTimes(1);
	});
});

suite("isVolumeAdjustable", () => {
	test("is false when the browser keeps the volume at 1 (iOS)", ({ expect }) => {
		// iOS ignores a volume set by the page, and reads it as 1
		const element = { volume: 1 };
		Object.defineProperty(element, "volume", { get: () => 1, set: () => {} });
		vi.stubGlobal("document", { createElement: () => element });
		try {
			expect(isVolumeAdjustable()).toBe(false);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
