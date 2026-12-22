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
// The owner of the mogomogo
const { session, toBrowser } = await mogomogo.openMogomogo({ mogomogoKey, fromBrowser });
await mogomogo.keepMutteringAlive({ mogomogoSessionId, mogomogoKey }); // => { tappersCount }
await mogomogo.stopMuttering({ mogomogoSessionId }); // => { closedMogomogoKey }
await mogomogo.closeMogomogo({ mogomogoKey }); // whoever is muttering

// Anyone you allow. The tapper session is linked to nobody, and nobody is notified.
const { session, toBrowser } = await mogomogo.tapMogomogo({ mogomogoKey });
await mogomogo.renegotiateTapperSession({ mogomogoSessionId, sessionDescription });
await mogomogo.keepTappingAlive({ mogomogoSessionId }); // => { isMuttererActive, tappersCount }
await mogomogo.stopTapping({ mogomogoSessionId });

// Public state
await mogomogo.getMogomogo({ mogomogoKey }); // => { isOpen, tappersCount }
await mogomogo.listOpenMogomogos({ limit: 100 }); // => mogomogoKey[]

// Periodically (only one process runs it when the storage supports `tryLock()`)
const { closedMogomogoKeys } = await mogomogo.cleanUpOutdatedSessions();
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
muttering.on("end", (reason) => render(reason)); // "stopped" | "sessionLost" | "connectionFailed"
await muttering.switchInputDevice(deviceId);
await muttering.setChannelMode("left"); // the tappers hear only L from now on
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

`routeChannels(stream, mode)` is the channel picking on its own, for a stream you publish yourself.

`Mutterer` / `Tapper` are the lower-level building blocks (a peer connection each, without keep-alive or playback).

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
