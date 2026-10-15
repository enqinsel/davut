import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { BrowserWebRTCTransport } from "./browser-transport";
import type { TransportCallbacks } from "./types";

function fixture(t: TestContext, play: () => Promise<void>) {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  const microphoneTrack = Object.assign(new EventTarget(), { enabled: true, stop() {} });
  const microphone = { getAudioTracks: () => [microphoneTrack], getTracks: () => [microphoneTrack] };
  class Channel extends EventTarget {
    readyState = "connecting";
    send() {}
    close() { this.readyState = "closed"; }
    open() { this.readyState = "open"; this.dispatchEvent(new Event("open")); }
  }
  const channel = new Channel();
  const peers: Peer[] = [];
  class Peer extends EventTarget {
    connectionState = "new";
    iceGatheringState = "complete";
    localDescription = { type: "offer", sdp: "test-sdp" };
    constructor() { super(); peers.push(this); }
    addTrack() {}
    createDataChannel() { return channel; }
    async createOffer() { return this.localDescription; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() { this.connectionState = "closed"; }
    connect() { this.connectionState = "connected"; this.dispatchEvent(new Event("connectionstatechange")); }
    attachAudio() {
      const event = new Event("track");
      Object.defineProperty(event, "track", { value: { kind: "audio" } });
      this.dispatchEvent(event);
    }
  }
  install("RTCPeerConnection", Peer);
  install("MediaStream", class { constructor(readonly tracks: unknown[]) {} });
  install("navigator", { mediaDevices: { getUserMedia: async () => microphone } });
  install("fetch", async (url: string) => {
    assert.equal(url, "/api/live/session", "only the mocked local exchange is allowed");
    return Response.json({ session: { id: "fake-session" }, transport: { type: "webrtc", sdp: "fake-answer" } });
  });
  const audio = { srcObject: null, play, pause() {}, autoplay: false, volume: 1 } as unknown as HTMLAudioElement;
  const readiness: boolean[] = [];
  const blocked: boolean[] = [];
  const callbacks: TransportCallbacks = {
    onEvent() {}, onFailure(message) { throw new Error(message); },
    onAudioOutputReady(ready) { readiness.push(ready); },
    onPlaybackBlocked(value) { blocked.push(value); },
    onConnectionState() {}, onMicrophoneEnded() {},
  };
  const transport = new BrowserWebRTCTransport(audio, callbacks);
  t.after(() => {
    transport.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  return { transport, channel, get peer() { return peers[0]; }, readiness, blocked, microphoneTrack };
}

const nextTask = () => new Promise((resolve) => setTimeout(resolve, 5));

test("negotiated output readiness never waits for playback or incoming voice frames", async (t) => {
  const f = fixture(t, () => new Promise<void>(() => {}));
  await f.transport.connect({ name: "Ada", mission: "Sohbet et", limitMinutes: 10 }, new AbortController().signal);
  f.peer.connect(); f.channel.open();
  await nextTask();
  assert.deepEqual(f.readiness, [], "no attached receiver means output is not ready");
  f.peer.attachAudio();
  await nextTask();
  assert.deepEqual(f.readiness, [true], "pending play() must not deadlock the automatic greeting");
  assert.equal(f.microphoneTrack.enabled, true, "silence/input remains flowing");
  f.channel.open(); f.peer.connect();
  await nextTask();
  assert.deepEqual(f.readiness, [true], "duplicate readiness does not retrigger the controller");
  f.transport.releaseMedia();
  assert.deepEqual(f.readiness, [true, false]);
});

test("immediate autoplay rejection blocks readiness and explicit playback retry can recover without frames", async (t) => {
  let allowed = false;
  const f = fixture(t, () => allowed ? new Promise<void>(() => {}) : Promise.reject(new DOMException("blocked", "NotAllowedError")));
  await f.transport.connect({ name: "Ada", mission: "Sohbet et", limitMinutes: 10 }, new AbortController().signal);
  f.peer.connect(); f.channel.open(); f.peer.attachAudio();
  await nextTask();
  assert.deepEqual(f.blocked, [true]);
  assert.deepEqual(f.readiness, []);
  allowed = true;
  void f.transport.resumeAudio();
  await nextTask();
  assert.deepEqual(f.readiness, [true]);
  assert.equal(f.blocked.at(-1), false);
});
