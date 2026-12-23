import { MediaInputError } from "./error.ts";

/**
 * Which channels of the input are sent
 *
 * - `stereo`: L and R as they are
 * - `mono`: L and R mixed down into one channel
 * - `left` / `right`: only that channel, sent as mono
 */
export type ChannelMode = "stereo" | "mono" | "left" | "right";

export const CHANNEL_MODES = [
	"stereo",
	"mono",
	"left",
	"right",
] as const satisfies readonly ChannelMode[];

/** An input stream with its channels routed by {@link routeChannels} */
export interface ChannelRouting {
	/** The stream to send */
	readonly stream: MediaStream;
	readonly mode: ChannelMode;
	/**
	 * The number of channels of the input.
	 * When it is 1 (a mono microphone), every mode sends the input as is.
	 */
	readonly inputChannelCount: number;
	/** Release the audio processing. The tracks of the input are left as they are. */
	close(): Promise<void>;
}

export interface RouteChannelsOptions {
	/** @default () => new AudioContext({ latencyHint: "interactive", sampleRate: 48_000 }) */
	createAudioContext?: (() => AudioContext) | undefined;
}

/**
 * Pick or mix the channels of an audio input stream
 *
 * `stereo`, and any mode for a mono input, return the input as is without audio processing.
 * The other modes go through Web Audio and return a new one-channel stream.
 * @throws {@link MediaInputError} (`processingFailed`) When Web Audio fails
 */
export const routeChannels = async (
	input: MediaStream,
	mode: ChannelMode,
	{
		createAudioContext = () => new AudioContext({ latencyHint: "interactive", sampleRate: 48_000 }),
	}: RouteChannelsOptions = {},
): Promise<ChannelRouting> => {
	const [track] = input.getAudioTracks();
	// Some browsers (Safari) do not tell the channel count. It is taken as 2 then, and a mono input is upmixed below
	const inputChannelCount = track?.getSettings().channelCount ?? 2;
	if (!track || mode === "stereo" || inputChannelCount < 2) {
		return { stream: input, mode, inputChannelCount, close: async () => {} };
	}

	let context: AudioContext;
	try {
		context = createAudioContext();
	} catch (thrown) {
		throw MediaInputError.from(thrown, "processingFailed");
	}
	try {
		return await connect(context, input, track, mode, inputChannelCount);
	} catch (thrown) {
		await context.close().catch(() => {});
		throw MediaInputError.from(thrown, "processingFailed");
	}
};

const connect = async (
	context: AudioContext,
	input: MediaStream,
	track: MediaStreamTrack,
	mode: Exclude<ChannelMode, "stereo">,
	inputChannelCount: number,
): Promise<ChannelRouting> => {
	const source = context.createMediaStreamSource(input);
	const destination = context.createMediaStreamDestination();
	destination.channelCount = 1;
	destination.channelCountMode = "explicit";
	// "speakers" mixes stereo down to mono as (L + R) / 2
	destination.channelInterpretation = "speakers";

	const nodes: AudioNode[] = [source];
	if (mode === "mono") {
		source.connect(destination);
	} else {
		// A splitter takes its input channels as they are ("discrete"), so the R of a mono input would be silent.
		// Upmix to stereo first ("speakers" copies mono to L and R), for an input whose channel count was not told
		const upmix = context.createGain();
		upmix.channelCount = 2;
		upmix.channelCountMode = "explicit";
		upmix.channelInterpretation = "speakers";
		const splitter = context.createChannelSplitter(2);
		source.connect(upmix);
		upmix.connect(splitter);
		splitter.connect(destination, mode === "left" ? 0 : 1);
		nodes.push(upmix, splitter);
	}
	await context.resume().catch(() => {});

	const stream = destination.stream;
	for (const output of stream.getAudioTracks()) output.contentHint = track.contentHint;

	return {
		stream,
		mode,
		inputChannelCount,
		close: async () => {
			for (const output of stream.getTracks()) output.stop();
			for (const node of nodes) node.disconnect();
			await context.close().catch(() => {});
		},
	};
};
