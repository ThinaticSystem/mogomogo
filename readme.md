# Mogomogo

もごもご

A library for one-to-many audio (and video) streaming over a WebRTC server (SFU).

- A **mutterer** publishes tracks.
- **Tappers** pull the tracks of a mutterer.
- Mogomogo does not know who the users are. A tapper session is not linked to anyone,
  so a mutterer can only know **how many** tappers there are.

## Usage

Mogomogo is split into three layers, each replaceable:

| Layer                             | Interface                                | Bundled                                      |
| --------------------------------- | ---------------------------------------- | -------------------------------------------- |
| WebRTC server (SFU)               | `WebRtcServerProvider`                   | `mogomogo/cf-realtime` (Cloudflare Realtime) |
| Storage of sessions and mogomogos | `StorageProvider`                        | `MemoryStorageProvider`, `mogomogo/redis`    |
| Browser ⇄ your backend            | `MutteringTransport`, `TappingTransport` | (your API)                                   |

Your application only decides **who may do what** (authentication, blocking, ...)
and forwards the requests. Mogomogo never stores who the users are.

### Server

```ts
import { Mogomogo } from "mogomogo";
import { CfRealtimeWebRtcServerProvider } from "mogomogo/cf-realtime";
import { RedisStorageProvider } from "mogomogo/redis";

const mogomogo = new Mogomogo({
	// Any implementation of `WebRtcServerProvider` can be used instead
	webRtcServerProvider: new CfRealtimeWebRtcServerProvider({ appId, apiToken }),
	// `MemoryStorageProvider` for a single process, or your own `StorageProvider`
	storageProvider: new RedisStorageProvider({ redis: new Redis() /* ioredis */ }),
	config: {
		// Sessions without keep-alive for this period are regarded as gone
		sessionTimeout: 60_000,
	},
});
```

A **mogomogo** is identified by a key of your application (a user ID, a channel ID, ...).
At most one mutterer mutters in a mogomogo at a time. Expose these through your API after authentication:

```ts
// The owner of the mogomogo. Whoever mutters in it already is stopped once the new one has started
const { session, toBrowser } = await mogomogo.openMogomogo({ mogomogoKey, fromBrowser });
await mogomogo.keepMutteringAlive({ mogomogoSessionId, mogomogoKey }); // => { tappersCount }
await mogomogo.stopMuttering({ mogomogoSessionId }); // => { closedMogomogoKey }
await mogomogo.closeMogomogo({ mogomogoKey }); // whoever is muttering

// Anyone you allow. The tapper session is linked to nobody, and nobody is notified.
const { session, toBrowser } = await mogomogo.tapMogomogo({ mogomogoKey });
await mogomogo.renegotiateTapperSession({ mogomogoSessionId, sessionDescription });
await mogomogo.keepTappingAlive({ mogomogoSessionId }); // => { isMuttererActive, tappersCount }
// Ask on every keep-alive whether the tapper may still tap (e.g. not blocked since): stopped when not
await mogomogo.keepTappingAlive({ mogomogoSessionId, canKeepTapping: ({ mogomogoKey }) => allowed(mogomogoKey) });
await mogomogo.stopTapping({ mogomogoSessionId });

// Public state
await mogomogo.getMogomogo({ mogomogoKey }); // => { isOpen, tappersCount }
await mogomogo.listOpenMogomogos({ limit: 100 }); // => mogomogoKey[]

// Periodically (only one process runs it when the storage supports `tryLock()`).
// `limit` bounds the tapper sessions forgotten at once, the rest is left to the next call
const { closedMogomogoKeys } = await mogomogo.cleanUpOutdatedSessions({ limit: 100 });
```

Without mogomogos, `startMuttering()` / `startTapping({ muttererMogomogoSessionId })` work on sessions directly.

### Browser

```ts
import { listAudioInputDevices, MutteringSession, TappingSession } from "mogomogo/client";

// Mutter. Captures the input device with the `music` profile (no echo cancellation,
// noise suppression, auto gain control or DTX; stereo Opus at a high bitrate) and keeps alive.
const muttering = await MutteringSession.start({
	transport: {
		start: (request) => api("open-mogomogo", request), // => { mogomogoSessionId, sessionDescription }
		keepAlive: (request) => api("keep-muttering-alive", request), // => { isActive, tappersCount }
		stop: (request) => api("stop-muttering", request),
	},
	maxBitrate: 256_000,
	channelMode: "stereo", // "stereo" | "mono" (L+R mixed down) | "left" | "right"
	deviceId: savedDeviceId,
	fallbackToDefaultDevice: true, // `muttering.unavailableDeviceId` tells when the saved device was gone
	reminderInterval: 15 * 60_000, // emits "reminder" every 15 minutes on air
});
muttering.on("reminder", (elapsed) => notify(elapsed));
muttering.on("tappersCount", (count) => render(count));
muttering.on("end", (reason, error) => render(reason)); // see "Errors and ends" below
muttering.on("backendReachable", (reachable) => renderReachable(reachable)); // keep-alives failing or not
muttering.on("inputEnded", () => askToSwitchDevice()); // the device was unplugged: silence is sent
await muttering.switchInputDevice(deviceId);
await muttering.setChannelMode("left"); // the tappers hear only L from now on (crossfaded in 15 ms, so that it does not click)
muttering.inputChannelCount; // 1 for a mono microphone, which sends the same sound in every mode
muttering.setReminderInterval(undefined); // no more reminders

// Asks for the microphone first when needed, so that the devices come with their labels
const devices = await listAudioInputDevices({ requestPermission: true });
await muttering.stop();

// Tap. Plays the stream and keeps alive.
const tapping = await TappingSession.start({
	transport: {
		start: () => api("tap-mogomogo", { mogomogoKey }), // => { mogomogoSessionId, tracks, ... }
		renegotiate: (request) => api("renegotiate", request),
		keepAlive: (request) => api("keep-tapping-alive", request), // => { isActive, tappersCount }
		stop: (request) => api("stop-tapping", request),
	},
});
tapping.volume = 0.5;
tapping.on("playbackBlocked", (blocked) => showPlayButton(blocked)); // then `tapping.resume()` on a click
```

`volume` has no effect on iOS, which leaves the volume to the device. `isVolumeAdjustable()` tells whether it works, so that a volume control can be hidden there.

`routeChannels(stream, mode)` is the channel picking on its own, for a stream you publish yourself. `routing.setMode(mode)` changes the mode on the same stream with a crossfade (`crossfadeDuration`, 15 ms by default). A stereo input goes through Web Audio in every mode for that, and the routed stream has two channels.

`Mutterer` / `Tapper` are the lower-level building blocks (a peer connection each, without keep-alive or playback).

### Errors and ends

Every error Mogomogo expects is a `MogomogoError`, with `code` and the underlying error in `cause`.
Bugs and misuse (e.g. a `TypeError`) are not wrapped, and an abort rejects with the `AbortError` of the signal.

Tell them apart with the `is...Error()` functions rather than `instanceof`: they look at `code`,
so they keep working when two copies of Mogomogo are bundled or the classes are reorganized.
`MogomogoServerError` / `MogomogoClientError` are unions which `switch (error.code)` narrows.

```ts
// On the server, the methods of the instance type `details` by the providers given to it
if (mogomogo.isWebRtcServerProviderError(error)) {
	logger.error(error.operation, error.details?.status); // `details` of Cloudflare Realtime here
}

// In the browser
session.on("end", (reason, error) => {
	if (isWebRtcError(error) && error.reason === "connectionTimedOut") showFirewallHint();
});
```

An adapter tells the type of its `details` with `ERROR_DETAILS`:

```ts
class MyProvider implements WebRtcServerProvider<{ retryAfter: number }> {
	declare readonly [ERROR_DETAILS]?: { retryAfter: number };
	// throw new WebRtcServerProviderError(message, { operation, details: { retryAfter } })
}
```

| Class                                                               | `code`                          | Thrown when                                                                                                                          |
| ------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `MogomogoSessionNotFoundError`                                      | `SESSION_NOT_FOUND`             | The session has gone. `reason: "replaced"` when another mutterer took over its mogomogo                                              |
| `MogomogoNotFoundError`                                             | `MOGOMOGO_NOT_FOUND`            | Nobody mutters in the mogomogo                                                                                                       |
| `WebRtcServerProviderError` (`CfRealtimeWebRtcServerProviderError`) | `WEB_RTC_SERVER_PROVIDER_ERROR` | The WebRTC server failed. `operation` tells the failed method, `details` what the provider tells (Cloudflare: `status`, `errorCode`) |
| `StorageProviderError`                                              | `STORAGE_PROVIDER_ERROR`        | The storage failed. `operation` tells the failed method                                                                              |
| `WebRtcError`                                                       | `WEB_RTC_ERROR`                 | The connection in the browser failed. `reason`: `connectionTimedOut`, `trackNotReceived`, `negotiationFailed`, ...                   |
| `MediaInputError`                                                   | `MEDIA_INPUT_ERROR`             | The input device cannot be used. `reason`: `notAllowed`, `notFound`, `notReadable`, `notSupported`, ...                              |
| `TransportError`                                                    | `TRANSPORT_ERROR`               | Your transport rejected. `operation` tells which, and `cause` is your own error                                                      |

Whatever a provider throws becomes `WebRtcServerProviderError` / `StorageProviderError`, so a provider does not have to wrap its errors.
When a method fails halfway, it undoes what it did as far as it can (e.g. closes the tracks it made), so that the caller can simply try again.
Failures Mogomogo gets over by itself (e.g. the WebRTC server failing to close the tracks of a session already forgotten)
are passed to `config.reportError` for logging.

A session in the browser is used once. It ends with one of these reasons, releasing everything it holds
(the connection, timers, the input device) before `end` is emitted. To go on, start a new session.

While it lasts, a session gets over a lost connection (e.g. the network changed from Wi-Fi to mobile data) by itself:
it makes a new connection after the connection stays `disconnected` for `reconnectDelay` (3 seconds) or `failed`,
retrying until `reconnectTimeout` (30 seconds, sooner when the browser gets back online).
The session on the backend is replaced through `transport.start`, so `mogomogoSessionId` changes,
and a tapper whose `keepAlive` says that the mutterer has gone taps once more through `transport.start`,
which follows the mutterer when your transport taps a mogomogo by its key (and ends with `sessionLost` otherwise).
It emits `reconnecting` and `reconnected`. `reconnect: false` turns it off.

| `end` reason         | When                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------- |
| `stopped`            | `stop()` was called                                                                      |
| `sessionLost`        | The backend says the session has gone (`keepAlive` resolved `{ isActive: false }`)       |
| `replaced`           | The backend says another session took over (`{ isActive: false, reason: "replaced" }`)   |
| `rejected`           | The backend refuses to keep the session (`{ isActive: false, reason: "rejected" }`)      |
| `backendUnreachable` | Keep-alives kept failing for `backendUnreachableTimeout` (the error is the 2nd argument) |
| `connectionFailed`   | The WebRTC connection failed (the error is the 2nd argument)                             |

### Build

`pnpm build` emits the library into `dist/`. It also runs on `prepare`,
so the package can be installed from Git.

## Development

### Setup

#### in VS Code

1. Setup Dev Containers in VS Code: [Dev Containers Documentation](https://code.visualstudio.com/docs/devcontainers/containers#_getting-started)
1. Open this project in Dev Container

   <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>P</kbd> -> `Dev Containers: Reopen in Container`

### Commands

#### Run

- **Terminal:** `pnpm dev`
- **VS Code:** Press <kbd>F5</kbd>

#### Format Code

- **Terminal:** `pnpm format`
- **VS Code:** <kbd>Ctrl</kbd> + <kbd>P</kbd> -> `task format`

#### Lint

- **Terminal:** `pnpm lint`
- **VS Code:** <kbd>Ctrl</kbd> + <kbd>P</kbd> -> `task lint`

#### Type Check

- **Terminal:** `pnpm typecheck`
- **VS Code:** <kbd>Ctrl</kbd> + <kbd>P</kbd> -> `task typecheck`

#### Run Tests

- **Terminal:** `pnpm test`
- **VS Code:** <kbd>Ctrl</kbd> + <kbd>P</kbd> -> `task test`

#### Run All Checks (Format, Lint, Type Check, Tests)

- **Terminal:** `pnpm check`
- **VS Code:** <kbd>Ctrl</kbd> + <kbd>P</kbd> -> `task check`

---

For other available scripts, please refer to the `scripts` section in [`package.json`](./package.json).
