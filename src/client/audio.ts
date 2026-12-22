import type { OpusParameters } from "./sdp.ts";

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

/** Audio input devices. Their labels may be empty until the permission to use a microphone is granted. */
export const listAudioInputDevices = async (
	mediaDevices: MediaDevices = navigator.mediaDevices,
): Promise<MediaDeviceInfo[]> =>
	(await mediaDevices.enumerateDevices()).filter(({ kind }) => kind === "audioinput");

/**
 * Get an audio stream from an input device with the given profile
 * @param opts.deviceId `MediaDeviceInfo.deviceId` of the input device
 */
export const getAudioStream = async ({
	profile,
	deviceId,
	mediaDevices = navigator.mediaDevices,
}: {
	profile: AudioProfile;
	deviceId?: string | undefined;
	mediaDevices?: MediaDevices;
}): Promise<MediaStream> => {
	const stream = await mediaDevices.getUserMedia({
		audio: {
			...profile.constraints,
			...(deviceId !== undefined ? { deviceId: { exact: deviceId } } : {}),
		},
		video: false,
	});
	for (const track of stream.getAudioTracks()) {
		track.contentHint = profile.contentHint;
	}
	return stream;
};
