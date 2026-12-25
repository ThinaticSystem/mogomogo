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
	/** The stream to send. It stays the same when the mode is changed by {@link setMode}. */
	readonly stream: MediaStream;
	readonly mode: ChannelMode;
	/**
	 * The number of channels of the input.
	 * When it is 1 (a mono microphone), every mode sends the input as is.
	 */
	readonly inputChannelCount: number;
	/**
	 * Change the mode on the same {@link stream}, crossfading from the current mode so that it does not click.
	 * It returns at once; the crossfade goes on for `crossfadeDuration`.
	 */
	setMode(mode: ChannelMode): void;
	/** Release the audio processing. The tracks of the input are left as they are. */
	close(): Promise<void>;
}

export interface RouteChannelsOptions {
	/** @default () => new AudioContext({ latencyHint: "interactive", sampleRate: 48_000 }) */
	createAudioContext?: (() => AudioContext) | undefined;
	/**
	 * Milliseconds of the crossfade when the mode is changed by {@link ChannelRouting.setMode}.
	 * Short enough not to be heard as a fade, long enough not to click.
	 * @default 15
	 */
	crossfadeDuration?: number | undefined;
}

/**
 * Pick or mix the channels of an audio input stream
 *
 * A mono input is returned as is without audio processing, whatever the mode.
 * Any other input goes through Web Audio, which keeps every mode ready, so that the mode can be changed on the fly
 * with a crossfade. The returned stream then has two channels: L and R in `stereo`, and the picked or mixed sound
 * on both channels in the other modes.
 * @throws {@link MediaInputError} (`processingFailed`) When Web Audio fails
 */
export const routeChannels = async (
	input: MediaStream,
	mode: ChannelMode,
	{
		createAudioContext = () => new AudioContext({ latencyHint: "interactive", sampleRate: 48_000 }),
		crossfadeDuration = 15,
	}: RouteChannelsOptions = {},
): Promise<ChannelRouting> => {
	const [track] = input.getAudioTracks();
	// Some browsers (Safari) do not tell the channel count. It is taken as 2 then, and a mono input is upmixed below
	const inputChannelCount = track?.getSettings().channelCount ?? 2;
	if (!track || inputChannelCount < 2) {
		let current = mode;
		return {
			stream: input,
			get mode() {
				return current;
			},
			inputChannelCount,
			setMode: (next) => {
				current = next;
			},
			close: async () => {},
		};
	}

	let context: AudioContext;
	try {
		context = createAudioContext();
	} catch (thrown) {
		throw MediaInputError.from(thrown, "processingFailed");
	}
	try {
		return await connect(context, input, track, mode, inputChannelCount, crossfadeDuration / 1000);
	} catch (thrown) {
		await context.close().catch(() => {});
		throw MediaInputError.from(thrown, "processingFailed");
	}
};

/** A node that takes its input as stereo: a mono input is copied to L and R ("speakers") */
const stereoGain = (context: AudioContext): GainNode => {
	const gain = context.createGain();
	gain.channelCount = 2;
	gain.channelCountMode = "explicit";
	gain.channelInterpretation = "speakers";
	return gain;
};

const connect = async (
	context: AudioContext,
	input: MediaStream,
	track: MediaStreamTrack,
	initialMode: ChannelMode,
	inputChannelCount: number,
	crossfadeSeconds: number,
): Promise<ChannelRouting> => {
	const source = context.createMediaStreamSource(input);
	const destination = context.createMediaStreamDestination();
	destination.channelCount = 2;
	destination.channelCountMode = "explicit";
	destination.channelInterpretation = "speakers";

	// A splitter takes its input channels as they are ("discrete"), so the R of a mono input would be silent.
	// Upmix to stereo first, for an input whose channel count was not told
	const upmix = stereoGain(context);
	source.connect(upmix);

	// "speakers" mixes stereo down to mono as (L + R) / 2
	const downmix = context.createGain();
	downmix.channelCount = 1;
	downmix.channelCountMode = "explicit";
	downmix.channelInterpretation = "speakers";
	upmix.connect(downmix);

	const splitter = context.createChannelSplitter(2);
	upmix.connect(splitter);

	// One gain for each mode, summed into the destination. Only the gain of the current mode is open
	const faders: Record<ChannelMode, GainNode> = {
		stereo: stereoGain(context),
		mono: stereoGain(context),
		left: stereoGain(context),
		right: stereoGain(context),
	};
	upmix.connect(faders.stereo);
	downmix.connect(faders.mono);
	splitter.connect(faders.left, 0);
	splitter.connect(faders.right, 1);
	for (const mode of CHANNEL_MODES) {
		faders[mode].gain.value = mode === initialMode ? 1 : 0;
		faders[mode].connect(destination);
	}
	await context.resume().catch(() => {});

	const stream = destination.stream;
	for (const output of stream.getAudioTracks()) output.contentHint = track.contentHint;

	let current = initialMode;
	return {
		stream,
		get mode() {
			return current;
		},
		inputChannelCount,
		setMode: (mode) => {
			if (mode === current) return;
			current = mode;
			const now = context.currentTime;
			for (const each of CHANNEL_MODES) {
				const { gain } = faders[each];
				// Start the ramp from where the gain is now, also in the middle of an earlier crossfade
				gain.cancelScheduledValues(now);
				gain.setValueAtTime(gain.value, now);
				gain.linearRampToValueAtTime(each === mode ? 1 : 0, now + crossfadeSeconds);
			}
		},
		close: async () => {
			for (const output of stream.getTracks()) output.stop();
			for (const node of [source, upmix, downmix, splitter, ...Object.values(faders)])
				node.disconnect();
			await context.close().catch(() => {});
		},
	};
};
