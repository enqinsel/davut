import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PhoneClientController } from "./client-controller";
import { readPhoneConfig } from "./config";
import { createPhoneServers, preparePhoneSocket } from "./http-server";
import { PhoneManager } from "./manager";
import { phoneRoute } from "./proxy";
import type { PhoneSocket } from "./provider";
import { phoneSocketDirectory } from "./socket-path";
import type { PhoneAction, PhoneStartRequest } from "./types";

class SimulatedSocket extends EventEmitter implements PhoneSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  failNextCommentary = false;
  send(data: string) {
    const event = JSON.parse(data) as Record<string, unknown>;
    if (event.type === "session.commentary.append" && this.failNextCommentary) {
      this.failNextCommentary = false;
      throw new Error("SIMULATED_PRIVATE_TRANSPORT_ERROR");
    }
    this.sent.push(event);
  }
  close() { this.readyState = 3; this.emit("close"); }
  terminate() { this.close(); }
  receive(event: Record<string, unknown>) {
    this.emit("message", Buffer.from(JSON.stringify({ event_id: randomUUID(), ...event })));
  }
}

test("phone commands cross client, Next route and real private socket into only the active Live connection", async () => {
  // An isolated working directory routes the production bridgeRequest to this
  // test's Unix socket. No .env file, real provider or network API is involved.
  const originalDirectory = process.cwd();
  const project = await mkdtemp(join(tmpdir(), "davut-command-chain-"));
  const environment = {
    OPENAI_API_KEY: "SIMULATED_OPENAI_KEY",
    TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
    TWILIO_AUTH_TOKEN: "b".repeat(32),
    TWILIO_PHONE_NUMBER: "+16620000000",
    TWILIO_ALLOWED_NUMBERS: "+905320000000",
    PUBLIC_MEDIA_BASE_URL: "https://command-test.ngrok.app",
  };
  const config = readPhoneConfig(environment);
  const sockets: SimulatedSocket[] = [];
  const createdCalls: string[] = [];
  const endedCalls: string[] = [];
  const manager = new PhoneManager(config, {
    diagnostics: true,
    provider: {
      create: async () => {
        const sid = `CA${randomUUID().replaceAll("-", "")}`;
        createdCalls.push(sid);
        return { sid, status: "queued" };
      },
      end: async (sid, status) => {
        endedCalls.push(sid);
        return { sid, status, duration: "7" };
      },
    },
    openLive: () => { const socket = new SimulatedSocket(); sockets.push(socket); return socket; },
  });
  const servers = createPhoneServers(config, manager);
  const statuses: number[] = [];
  const localFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input), "http://127.0.0.1:3000");
    assert.equal(url.href, "http://127.0.0.1:3000/api/phone");
    const headers = new Headers(init?.headers);
    headers.set("host", url.host);
    headers.set("origin", url.origin);
    headers.set("sec-fetch-site", "same-origin");
    // Intentionally omit the bridge dependency: exercise the real guarded UDS proxy.
    const response = await phoneRoute(new Request(url, { ...init, headers }), { environment });
    statuses.push(response.status);
    return response;
  };
  const client = new PhoneClientController(localFetch);
  const action = (body: PhoneAction) => localFetch("/api/phone", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const start = async () => {
    const settings: PhoneStartRequest = {
      requestId: randomUUID(), confirmed: true, name: "Simülasyon",
      phone: environment.TWILIO_ALLOWED_NUMBERS, mission: "SIMULATED_PRIVATE_MISSION",
      voice: "cedar", limitMinutes: 2,
    };
    await client.start(settings);
    const sessionId = client.getSnapshot().session!.localSessionId!;
    const media = new SimulatedSocket();
    manager.attachMedia(sessionId, media);
    const streamSid = `MZ${randomUUID().replaceAll("-", "")}`;
    media.receive({ event: "start", streamSid, start: {
      accountSid: config.accountSid, callSid: createdCalls.at(-1), streamSid,
      tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
    } });
    const live = sockets.at(-1)!;
    live.emit("open");
    live.receive({ type: "session.started", session: { id: `live_${randomUUID()}` } });
    await client.refresh();
    assert.equal(client.getSnapshot().session?.status, "live");
    return { sessionId, media, live };
  };
  try {
    process.chdir(project);
    const socketPath = await preparePhoneSocket();
    servers.control.listen(socketPath);
    await once(servers.control, "listening");
    await chmod(socketPath, 0o600);
    await client.refresh();
    assert.equal(client.getSnapshot().config?.ready, true);
    const first = await start();

    const content = "SIMULATED_PRIVATE_COMMENTARY";
    await client.command(content, "commentary");
    const command = client.getSnapshot().session!.commands.at(-1)!;
    assert.match(command.id, /^[0-9a-f-]{36}$/);
    assert.equal(command.status, "pending", "HTTP success must not imply API acknowledgement");
    assert.deepEqual(first.live.sent.at(-1), {
      type: "session.commentary.append", event_id: command.id, delegation_id: null, content,
    });

    first.live.receive({ type: "session.instructions.appended", client_event_id: command.id });
    first.live.receive({ type: "session.commentary.appended", client_event_id: randomUUID() });
    await client.refresh();
    assert.equal(client.getSnapshot().session!.commands.at(-1)!.status, "pending", "kind and command id must both match");
    first.live.receive({ type: "session.commentary.appended", client_event_id: command.id, start_ms: 30, end_ms: 40 });
    await client.refresh();
    assert.equal(client.getSnapshot().session!.commands.at(-1)!.status, "accepted");
    assert.equal(client.getSnapshot().session!.transcripts.length, 0, "an ACK is not a spoken transcript");
    assert.equal(first.media.sent.length, 0, "an ACK does not manufacture telephone playback");

    const sentBeforeDuplicate = first.live.sent.length;
    assert.equal((await action({ action: "command", sessionId: first.sessionId, commandId: command.id, kind: "commentary", content })).status, 200);
    assert.equal(first.live.sent.length, sentBeforeDuplicate, "replayed command id must not resend commentary");
    assert.equal((await action({ action: "command", sessionId: randomUUID(), commandId: randomUUID(), kind: "commentary", content })).status, 404);
    assert.equal(first.live.sent.length, sentBeforeDuplicate, "a stale session cannot reach the active socket");

    await client.command("SIMULATED_REJECTED_COMMENTARY", "commentary");
    const rejected = client.getSnapshot().session!.commands.at(-1)!;
    first.live.receive({ type: "error", error: {
      client_event_id: rejected.id, code: "invalid_value", message: "SIMULATED_PRIVATE_UPSTREAM_MESSAGE",
    } });
    await client.refresh();
    assert.equal(client.getSnapshot().session!.commands.at(-1)!.status, "error");
    assert.equal(client.getSnapshot().session?.status, "live", "a rejected operator command does not end a healthy call");
    assert.equal(JSON.stringify(client.getSnapshot()).includes("SIMULATED_PRIVATE_UPSTREAM_MESSAGE"), false);

    // Count transport acceptance separately from API injection and final speech.
    let report = manager.getDiagnostics().report!;
    assert.equal(report.counters.operatorCommandRequests, 4);
    assert.equal(report.counters.operatorCommandSessionMismatch, 1);
    assert.equal(report.counters.operatorCommandDuplicates, 1);
    assert.equal(report.counters.operatorCommentarySent, 2);
    assert.equal(report.counters.operatorCommentaryAccepted, 1);
    assert.equal(report.counters.operatorCommandsApiErrors, 1);
    assert.equal(report.counters.operatorUnknownAcknowledgements, 2);
    assert.equal(report.counters.operatorCommandsWithoutInput, 2);
    assert.equal(report.metrics.operatorCommandAckWaitMs!.count, 2);
    await client.command("SIMULATED_PENDING_UNTIL_CLOSE", "commentary");

    await client.stop();
    first.live.receive({ type: "session.closed", reason: "close_requested", usage: { seconds: 7 } });
    await client.refresh();
    report = manager.getDiagnostics().report!;
    assert.equal(report.counters.operatorCommandsUnconfirmed, 1);
    await client.acknowledgeArchive(first.sessionId);
    const second = await start();
    await client.command("SIMULATED_SECOND_CALL_COMMENTARY", "commentary");
    const secondCommand = client.getSnapshot().session!.commands.at(-1)!;
    assert.notEqual(secondCommand.id, command.id);
    assert.equal(second.live.sent.at(-1)!.event_id, secondCommand.id);
    const oldSendCount = first.live.sent.length;
    first.live.receive({ type: "session.commentary.appended", client_event_id: secondCommand.id });
    first.live.receive({ type: "error", error: { client_event_id: secondCommand.id, code: "invalid_value" } });
    await client.refresh();
    assert.equal(client.getSnapshot().session!.commands.at(-1)!.status, "pending", "late events from the old socket cannot acknowledge or reject a new call's command");
    assert.equal(first.live.sent.length, oldSendCount);
    second.live.receive({ type: "session.commentary.appended", client_event_id: secondCommand.id, start_ms: 10, end_ms: 20 });
    await client.refresh();
    assert.equal(client.getSnapshot().session!.commands.at(-1)!.status, "accepted");

    second.live.failNextCommentary = true;
    await assert.rejects(client.command("SIMULATED_UNSENT_COMMENTARY", "commentary"));
    assert.equal(statuses.at(-1), 502, "a definite local send failure must not return HTTP 200");
    await client.refresh();
    assert.equal(client.getSnapshot().session!.commands.at(-1)!.status, "error");
    assert.equal(second.live.sent.filter((event) => event.content === "SIMULATED_UNSENT_COMMENTARY").length, 0);
    assert.equal(manager.getDiagnostics().report!.counters.operatorCommandsSendFailed, 1);
    assert.equal(manager.getDiagnostics().report!.counters.operatorCommentarySent, 1, "failed send does not count as delivered to the socket");
    const diagnostics = JSON.stringify(manager.getDiagnostics());
    for (const privateValue of [content, "SIMULATED_SECOND_CALL_COMMENTARY", "SIMULATED_UNSENT_COMMENTARY", "SIMULATED_PRIVATE_TRANSPORT_ERROR", config.authToken, config.openAiKey, config.allowedNumbers[0], second.sessionId, secondCommand.id]) {
      assert.equal(diagnostics.includes(privateValue), false, "numeric diagnostics must not expose content or identifiers");
    }
    assert.equal(JSON.stringify(client.getSnapshot()).includes("SIMULATED_PRIVATE_TRANSPORT_ERROR"), false);
    assert.equal(createdCalls.length, 2, "only the two explicitly simulated starts run");
    assert.ok(endedCalls.includes(createdCalls[0]));
    assert.equal(second.media.sent.some((event) => event.event === "clear"), false);
    second.live.receive({ type: "session.closed", reason: "close_requested", usage: { seconds: 7 } });
  } finally {
    client.dispose();
    await manager.shutdown();
    servers.control.closeAllConnections();
    await new Promise<void>((resolve) => servers.control.close(() => resolve()));
    servers.websocket.close();
    process.chdir(originalDirectory);
    await rm(phoneSocketDirectory(project), { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
});
