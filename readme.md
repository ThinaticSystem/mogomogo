# Mogomogo

もごもご

A library for one-to-many audio (and video) streaming over a WebRTC server (SFU).

- A **mutterer** publishes tracks.
- **Tappers** pull the tracks of a mutterer.
- Mogomogo does not know who the users are. A tapper session is not linked to anyone,
  so a mutterer can only know **how many** tappers there are.

## Usage

### Server

```ts
import { Mogomogo, MemoryStorageProvider } from "mogomogo";
import { CfRealtimeWebRtcServerProvider } from "mogomogo/cf-realtime";

const mogomogo = new Mogomogo({
	// Any implementation of `WebRtcServerProvider` can be used instead
	webRtcServerProvider: new CfRealtimeWebRtcServerProvider({ appId, apiToken }),
	// Any implementation of `StorageProvider` (RDB, Redis, ...) can be used instead
	storageProvider: new MemoryStorageProvider(),
	config: {
		// Sessions without keep-alive for this period are regarded as gone
		sessionTimeout: 60_000,
	},
});

// Expose these through your API with your own authentication
await mogomogo.startMuttering({ fromBrowser });
await mogomogo.keepMutteringAlive({ mogomogoSessionId }); // => { tappersCount }
await mogomogo.stopMuttering({ mogomogoSessionId });

await mogomogo.startTapping({ muttererMogomogoSessionId });
await mogomogo.renegotiateTapperSession({ mogomogoSessionId, sessionDescription });
await mogomogo.keepTappingAlive({ mogomogoSessionId }); // => { isMuttererActive, tappersCount }
await mogomogo.stopTapping({ mogomogoSessionId });

// Periodically
await mogomogo.cleanUpOutdatedSessions();
```

### Browser

```ts
import { AUDIO_PROFILES, Mutterer, Tapper, getAudioStream } from "mogomogo/client";

// Publish (the `music` profile turns off echo cancellation / noise suppression / AGC / DTX
// and negotiates stereo Opus at a high bitrate)
const stream = await getAudioStream({ profile: AUDIO_PROFILES.music });
const mutterer = await Mutterer.start({
	stream,
	profile: AUDIO_PROFILES.music,
	signaling: {
		startMuttering: (request) => callYourBackend("start-muttering", request),
		stopMuttering: (request) => callYourBackend("stop-muttering", request),
	},
});

// Listen
const tapper = await Tapper.start({
	opus: { stereo: true },
	signaling: {
		startTapping: () => callYourBackend("start-tapping", { muttererSessionId }),
		renegotiate: (request) => callYourBackend("renegotiate-tapping", request),
		stopTapping: (request) => callYourBackend("stop-tapping", request),
	},
});
audioElement.srcObject = tapper.stream;
```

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
