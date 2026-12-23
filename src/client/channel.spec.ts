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

suite("routeChannels", () => {
	test("sends a stereo input as is", async ({ expect }) => {
		const { input, contexts, routing } = route(2, "stereo");
		const result = await routing;
		expect(result.stream).toBe(input);
		expect(result.inputChannelCount).toBe(2);
		expect(contexts).toEqual([]);
	});

	test.for(["stereo", "mono", "left", "right"] as const)(
		"sends a mono input as is (%s)",
		async (mode, { expect }) => {
			const { input, contexts, routing } = route(1, mode);
			const result = await routing;
			expect(result.stream).toBe(input);
			expect(result.mode).toBe(mode);
			expect(result.inputChannelCount).toBe(1);
			expect(contexts).toEqual([]);
		},
	);

	test("mixes L and R down into one channel", async ({ expect }) => {
		const { input, contexts, routing } = route(2, "mono");
		const result = await routing;
		const [context] = contexts;
		const source = context!.nodes.find((node) => node.type === "source")!;
		const destination = context!.nodes.find((node) => node.type === "destination")!;

		expect(source.stream).toBe(input);
		expect(source.connections).toEqual([{ to: destination, output: 0 }]);
		expect(destination.channelCount).toBe(1);
		expect(destination.channelCountMode).toBe("explicit");
		expect(destination.channelInterpretation).toBe("speakers");
		expect(result.stream).toBe(destination.stream);
		expect(context!.state).toBe("running");
	});

	test.for([
		["left", 0],
		["right", 1],
	] as const)("sends only %s", async ([mode, output], { expect }) => {
		const { contexts, routing } = route(2, mode);
		const result = await routing;
		const [context] = contexts;
		const source = context!.nodes.find((node) => node.type === "source")!;
		const upmix = context!.nodes.find((node) => node.type === "gain")!;
		const splitter = context!.nodes.find((node) => node.type === "splitter")!;
		const destination = context!.nodes.find((node) => node.type === "destination")!;

		expect(source.connections).toEqual([{ to: upmix, output: 0 }]);
		expect(upmix.connections).toEqual([{ to: splitter, output: 0 }]);
		expect(splitter.connections).toEqual([{ to: destination, output }]);
		expect(result.stream).toBe(destination.stream);
	});

	// Safari does not tell the channel count: a mono input must not leave R silent
	test("upmixes the input to stereo before picking a channel", async ({ expect }) => {
		const { contexts, routing } = route(2, "right");
		await routing;
		const upmix = contexts[0]!.nodes.find((node) => node.type === "gain")!;

		expect(upmix.channelCount).toBe(2);
		expect(upmix.channelCountMode).toBe("explicit");
		expect(upmix.channelInterpretation).toBe("speakers");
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
