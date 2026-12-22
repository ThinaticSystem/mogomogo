import type { MutteringTransport, TappingTransport } from "./session.ts";

import { beforeAll, suite, test, vi } from "vitest";

import {
	FakeAudioContext,
	FakeMediaElement,
	FakePeerConnection,
	fakeMediaDevices,
	installFakeWebRtc,
} from "../util/test/fake-webrtc.ts";
import { isAudioInputPermitted, listAudioInputDevices } from "./audio.ts";
import { MutteringSession, TappingSession } from "./session.ts";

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

	test("ends when the connection fails", async ({ expect }) => {
		const { transport } = mutteringTransport();
		const session = await MutteringSession.start({ transport, mediaDevices: fakeMediaDevices() });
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

		await session.setChannelMode("stereo");
		expect(session.channelMode).toBe("stereo");
		expect(contexts[0]!.state).toBe("closed");
		const input = session.stream.getTracks()[0] as unknown as { stopped: boolean };
		expect(sender().track).toBe(input);
		expect(input.stopped).toBe(false);

		// Switching the device keeps the channel mode
		await session.setChannelMode("right");
		await session.switchInputDevice("mic");
		expect(session.channelMode).toBe("right");
		expect(input.stopped).toBe(true);
		expect(contexts).toHaveLength(3);
		expect(contexts[1]!.state).toBe("closed");

		await session.stop();
		expect(contexts[2]!.state).toBe("closed");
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
