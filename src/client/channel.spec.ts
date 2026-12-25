import type { FakeAudioNode } from "../util/test/fake-webrtc.ts";

import { suite, test } from "vitest";

import {
	FakeAudioContext,
	FakeMediaStream,
	FakeMediaStreamTrack,
} from "../util/test/fake-webrtc.ts";
import { routeChannels } from "./channel.ts";

const route = (channelCount: number, mode: Parameters<typeof routeChannels>[1]) => {
	const input = new FakeMediaStream([new FakeMediaStreamTrack(channelCount)]);
	const contexts: FakeAudioContext[] = [];
	const routing = routeChannels(input as unknown as MediaStream, mode, {
		createAudioContext: () => {
			const context = new FakeAudioContext();
			contexts.push(context);
			return context as unknown as AudioContext;
		},
	});
	return { input, contexts, routing };
};

const graphOf = (context: FakeAudioContext) => {
	const nodes = context.nodes;
	const source = nodes.find((node) => node.type === "source")!;
	const destination = nodes.find((node) => node.type === "destination")!;
	const splitter = nodes.find((node) => node.type === "splitter")!;
	const [upmix] = source.connections.map(({ to }) => to);
	const downmix = upmix!.connections.find(({ to }) => to.channelCount === 1)!.to;
	const faders = nodes.filter((node) => node.connections.some(({ to }) => to === destination));
	const faderOf = (from: FakeAudioNode, output = 0) =>
		from.connections.find((c) => c.output === output && faders.includes(c.to))!.to;
	return {
		source,
		destination,
		splitter,
		upmix: upmix!,
		downmix,
		faders: {
			stereo: faderOf(upmix!),
			mono: faderOf(downmix),
			left: faderOf(splitter, 0),
			right: faderOf(splitter, 1),
		},
	};
};

suite("routeChannels", () => {
	test.for(["stereo", "mono", "left", "right"] as const)(
		"sends a mono input as is (%s)",
		async (mode, { expect }) => {
			const { input, contexts, routing } = route(1, mode);
			const result = await routing;
			expect(result.stream).toBe(input);
			expect(result.mode).toBe(mode);
			expect(result.inputChannelCount).toBe(1);
			result.setMode("left");
			expect(result.mode).toBe("left");
			expect(result.stream).toBe(input);
			expect(contexts).toEqual([]);
		},
	);

	test("keeps every mode ready and opens only the current one", async ({ expect }) => {
		const { input, contexts, routing } = route(2, "left");
		const result = await routing;
		const [context] = contexts;
		const { source, destination, faders } = graphOf(context!);

		expect(source.stream).toBe(input);
		expect(result.stream).toBe(destination.stream);
		expect(result.inputChannelCount).toBe(2);
		expect(destination.channelCount).toBe(2);
		expect(destination.channelCountMode).toBe("explicit");
		expect(faders.left.gain.value).toBe(1);
		expect(faders.stereo.gain.value).toBe(0);
		expect(faders.mono.gain.value).toBe(0);
		expect(faders.right.gain.value).toBe(0);
		expect(context!.state).toBe("running");
	});

	test("mixes L and R down into one channel for mono", async ({ expect }) => {
		const { contexts, routing } = route(2, "mono");
		await routing;
		const { downmix, faders } = graphOf(contexts[0]!);

		expect(downmix.channelCount).toBe(1);
		expect(downmix.channelCountMode).toBe("explicit");
		// "speakers" mixes stereo down as (L + R) / 2
		expect(downmix.channelInterpretation).toBe("speakers");
		// and copies the mixed sound to L and R again
		expect(faders.mono.channelCount).toBe(2);
		expect(faders.mono.channelInterpretation).toBe("speakers");
	});

	// Safari does not tell the channel count: a mono input must not leave R silent
	test("upmixes the input to stereo before picking a channel", async ({ expect }) => {
		const { contexts, routing } = route(2, "right");
		await routing;
		const { upmix, splitter } = graphOf(contexts[0]!);

		expect(upmix.channelCount).toBe(2);
		expect(upmix.channelCountMode).toBe("explicit");
		expect(upmix.channelInterpretation).toBe("speakers");
		expect(upmix.connections.map(({ to }) => to)).toContain(splitter);
	});

	test("crossfades to the new mode on the same stream", async ({ expect }) => {
		const { contexts, routing } = route(2, "stereo");
		const result = await routing;
		const [context] = contexts;
		const { faders } = graphOf(context!);
		const stream = result.stream;
		context!.currentTime = 3;

		result.setMode("right");
		expect(result.mode).toBe("right");
		expect(result.stream).toBe(stream);
		expect(faders.stereo.gain.events).toEqual([
			{ type: "cancel", time: 3 },
			{ type: "set", value: 1, time: 3 },
			{ type: "ramp", value: 0, time: 3.015 },
		]);
		expect(faders.right.gain.events).toEqual([
			{ type: "cancel", time: 3 },
			{ type: "set", value: 0, time: 3 },
			{ type: "ramp", value: 1, time: 3.015 },
		]);
		expect(faders.left.gain.events.at(-1)).toEqual({ type: "ramp", value: 0, time: 3.015 });
	});

	test("takes the crossfade duration", async ({ expect }) => {
		const input = new FakeMediaStream([new FakeMediaStreamTrack(2)]);
		const context = new FakeAudioContext();
		const result = await routeChannels(input as unknown as MediaStream, "stereo", {
			createAudioContext: () => context as unknown as AudioContext,
			crossfadeDuration: 40,
		});
		result.setMode("mono");
		expect(graphOf(context).faders.mono.gain.events.at(-1)).toEqual({
			type: "ramp",
			value: 1,
			time: 0.04,
		});
	});

	test("does nothing when the mode stays the same", async ({ expect }) => {
		const { contexts, routing } = route(2, "left");
		const result = await routing;
		result.setMode("left");
		expect(graphOf(contexts[0]!).faders.left.gain.events).toEqual([]);
	});

	test("releases the audio processing but leaves the input", async ({ expect }) => {
		const { input, contexts, routing } = route(2, "left");
		const result = await routing;
		await result.close();

		expect(contexts[0]!.state).toBe("closed");
		expect(
			contexts[0]!.nodes.every((node) => node.type === "destination" || node.disconnected),
		).toBe(true);
		expect((result.stream.getTracks()[0] as unknown as FakeMediaStreamTrack).stopped).toBe(true);
		expect(input.getTracks()[0]!.stopped).toBe(false);
	});
});
