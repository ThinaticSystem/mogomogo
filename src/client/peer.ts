import { MogomogoClientError } from "./error.ts";

export const DEFAULT_RTC_CONFIGURATION: RTCConfiguration = {
	iceServers: [
		{
			urls: "stun:stun.cloudflare.com:3478",
		},
	],
	bundlePolicy: "max-bundle",
};

/**
 * Wait until the peer connection gets connected
 *
 * Set this up before `setRemoteDescription()` to avoid missing the state change.
 * @throws {@link MogomogoClientError} When the connection fails or times out
 */
export const waitForConnection = (
	peerConnection: RTCPeerConnection,
	{ timeout }: { timeout: number },
): Promise<void> =>
	new Promise<void>((resolve, reject) => {
		const cleanUp = () => {
			clearTimeout(timer);
			peerConnection.removeEventListener("connectionstatechange", onChange);
		};
		const onChange = () => {
			switch (peerConnection.connectionState) {
				case "connected":
					cleanUp();
					resolve();
					break;
				case "failed":
				case "closed":
					cleanUp();
					reject(
						new MogomogoClientError(`Peer connection ${peerConnection.connectionState}`),
					);
					break;
			}
		};
		const timer = setTimeout(() => {
			cleanUp();
			reject(new MogomogoClientError(`Peer connection timed out after ${timeout} ms`));
		}, timeout);
		peerConnection.addEventListener("connectionstatechange", onChange);
		onChange();
	});

/** Connection state of a mutterer or a tapper */
export type ConnectionState = RTCPeerConnectionState;

/** Subscribe to the connection state. Returns a function to unsubscribe. */
export const onConnectionStateChange = (
	peerConnection: RTCPeerConnection,
	listener: (state: ConnectionState) => void,
): (() => void) => {
	const handler = () => listener(peerConnection.connectionState);
	peerConnection.addEventListener("connectionstatechange", handler);
	return () => peerConnection.removeEventListener("connectionstatechange", handler);
};
