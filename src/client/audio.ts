import type { OpusParameters } from "./sdp.ts";

import { isMediaInputError, MediaInputError } from "./error.ts";

/** How the audio is captured, encoded and sent */
export interface AudioProfile {
	/** Constraints passed to `getUserMedia()` */
	constraints: MediaTrackConstraints;
	/** `MediaStreamTrack.contentHint` */
	contentHint: "" | "speech" | "speech-recognition" | "music";
	/** Opus parameters negotiated in SDP */
	opus: OpusParameters;
	/** `RTCRtpEncodingParameters.maxBitrate` in bits per second */
	maxBitrate?: number | undefined;
}

/**
 * Constraints turning off the voice processing of browsers
 * (echo cancellation, noise suppression, auto gain control and voice isolation)
 */
const NO_VOICE_PROCESSING_CONSTRAINTS: MediaTrackConstraints = Object.assign(
	{
		echoCancellation: false,
		noiseSuppression: false,
		autoGainControl: false,
	} satisfies MediaTrackConstraints,
	// Not in the DOM typings yet
	{ voiceIsolation: false },
);

export const AUDIO_PROFILES = {
	/** Tuned for conversations: voice processing on, mono, DTX on */
	voice: {
		constraints: {
			echoCancellation: true,
			noiseSuppression: true,
			autoGainControl: true,
		},
		contentHint: "speech",
		opus: {
			stereo: false,
			useDtx: true,
			useInbandFec: true,
		},
		maxBitrate: 64_000,
	},
	/**
	 * Tuned for music: voice processing off, stereo, high bitrate, DTX off
	 *
	 * DTX is turned off because it works like a noise gate on quiet passages.
	 */
	music: {
		constraints: {
			...NO_VOICE_PROCESSING_CONSTRAINTS,
			channelCount: { ideal: 2 },
			sampleRate: { ideal: 48_000 },
			sampleSize: { ideal: 16 },
		},
		contentHint: "music",
		opus: {
			stereo: true,
			maxAverageBitrate: 256_000,
			useDtx: false,
			useInbandFec: true,
			maxPlaybackRate: 48_000,
		},
		maxBitrate: 256_000,
	},
} as const satisfies Record<string, AudioProfile>;

/** A copy of the profile with its bitrate (both RTP and Opus) replaced */
export const withMaxBitrate = (profile: AudioProfile, maxBitrate: number): AudioProfile => ({
	...profile,
	opus: { ...profile.opus, maxAverageBitrate: maxBitrate },
	maxBitrate,
});

/**
 * Audio input devices. Their labels may be empty until the permission to use a microphone is granted.
 * @throws {@link MediaInputError} When the devices cannot be listed or the permission is denied
 */
export const listAudioInputDevices = async ({
	mediaDevices = defaultMediaDevices(),
	requestPermission = false,
}: {
	mediaDevices?: MediaDevices | undefined;
	/**
	 * Ask for the permission of the microphone first when it is not granted yet,
	 * so that the devices come with their IDs and labels
	 */
	requestPermission?: boolean | undefined;
} = {}): Promise<MediaDeviceInfo[]> => {
	try {
		const devices = await listAudioInputs(requireMediaDevices(mediaDevices));
		if (!requestPermission || isAudioInputPermitted(devices)) return devices;

		const stream = await requireMediaDevices(mediaDevices).getUserMedia({
			audio: true,
			video: false,
		});
		for (const track of stream.getTracks()) track.stop();
		return await listAudioInputs(requireMediaDevices(mediaDevices));
	} catch (thrown) {
		throw MediaInputError.from(thrown);
	}
};

const listAudioInputs = async (mediaDevices: MediaDevices) =>
	(await mediaDevices.enumerateDevices()).filter(({ kind }) => kind === "audioinput");

/** `navigator.mediaDevices`, which is `undefined` out of a secure context (e.g. `http:`) */
const defaultMediaDevices = (): MediaDevices | undefined =>
	typeof navigator === "undefined" ? undefined : navigator.mediaDevices;

const requireMediaDevices = (mediaDevices: MediaDevices | undefined): MediaDevices => {
	if (typeof mediaDevices?.getUserMedia !== "function")
		throw new MediaInputError("This browser cannot capture audio here", { reason: "notSupported" });
	return mediaDevices;
};

/**
 * Whether the devices listed by {@link listAudioInputDevices} come with their labels,
 * which browsers hide until the permission of the microphone is granted
 */
export const isAudioInputPermitted = (devices: readonly MediaDeviceInfo[]): boolean =>
	devices.some(({ label }) => label !== "");

/**
 * Whether an error of `getUserMedia()` says that the requested device is not there
 * (as opposed to the permission being denied)
 */
export const isDeviceUnavailableError = (error: unknown): boolean =>
	isMediaInputError(error)
		? error.reason === "notFound"
		: error instanceof Error &&
			(error.name === "OverconstrainedError" || error.name === "NotFoundError");

/**
 * Get an audio stream from an input device with the given profile
 * @param opts.deviceId `MediaDeviceInfo.deviceId` of the input device
 * @throws {@link MediaInputError} When the input cannot be used (`reason` tells why)
 */
export const getAudioStream = async ({
	profile,
	deviceId,
	mediaDevices = defaultMediaDevices(),
}: {
	profile: AudioProfile;
	deviceId?: string | undefined;
	mediaDevices?: MediaDevices | undefined;
}): Promise<MediaStream> => {
	let stream: MediaStream;
	try {
		stream = await requireMediaDevices(mediaDevices).getUserMedia({
			audio: {
				...profile.constraints,
				...(deviceId !== undefined ? { deviceId: { exact: deviceId } } : {}),
			},
			video: false,
		});
	} catch (thrown) {
		throw MediaInputError.from(thrown);
	}
	for (const track of stream.getAudioTracks()) {
		track.contentHint = profile.contentHint;
	}
	return stream;
};
