import { parentPort, workerData } from 'node:worker_threads';
import { constants, openSync, closeSync, writeSync, readFileSync, fsyncSync, lstatSync, realpathSync, renameSync, unlinkSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { decodeMuLaw, wavHeader } from './local-recording-codec.mjs';

const MAX_SAMPLES = 8000 * 60 * 10;
const MAX_JOURNAL = 64 * 1024 * 1024;
const MAGIC = 0x44565431;
const directory = workerData.directory;
const journal = join(directory, 'audio.journal');
let fd = null;
let size = 0;
let failed = false;
let finishing = false;
function safeFile(path, optional = false) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe file');
    return stat;
  } catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
}
function safeDirectory() {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(directory) !== resolve(directory) || (process.getuid && stat.uid !== process.getuid())) throw new Error('Unsafe directory');
}
function writeFully(handle, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(handle, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error('Incomplete write');
    offset += written;
  }
}
function removeOwned(path) { if (safeFile(path, true)) unlinkSync(path); }
function append(kind, start, arrival, pcm = Buffer.alloc(0)) {
  if (size + pcm.length + 20 > MAX_JOURNAL) throw new Error('Recording limit');
  const header = Buffer.alloc(20);
  header.writeUInt32LE(MAGIC, 0); header[4] = kind;
  header.writeUInt32LE(start, 8); header.writeUInt32LE(arrival, 12); header.writeUInt32LE(pcm.length, 16);
  writeFully(fd, header); if (pcm.length) writeFully(fd, pcm);
  size += header.length + pcm.length;
}
function fail() {
  failed = true;
  parentPort.postMessage({ type: 'failure' });
}
async function encode() {
  safeDirectory();
  const path = join(directory, 'audio.mp3');
  const temporary = join(directory, 'audio.mp3.tmp');
  removeOwned(temporary);
  const outputFd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  closeSync(outputFd);
  const executables = workerData.ffmpegPath ? [workerData.ffmpegPath] : ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'];
  const deadline = Date.now() + 12_000;
  for (const executable of executables) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    safeDirectory();
    const success = await new Promise((resolve) => {
      const process = spawn(executable, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', join(directory, 'audio.wav'), '-codec:a', 'libmp3lame', '-b:a', '64k', '-ar', '16000', '-ac', '2', '-f', 'mp3', temporary], { shell: false, stdio: 'ignore' });
      const timer = setTimeout(() => { process.kill('SIGKILL'); resolve(false); }, remaining);
      process.once('error', () => { clearTimeout(timer); resolve(false); });
      process.once('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
    });
    if (success && safeFile(temporary).size > 0) {
      if (safeFile(path, true)) throw new Error('Existing output');
      chmodSync(temporary, 0o600); renameSync(temporary, path); return true;
    }
  }
  removeOwned(temporary); return false;
}
async function finish(cutoff) {
  if (finishing) return;
  finishing = true;
  safeDirectory();
  if (fd !== null) { fsyncSync(fd); closeSync(fd); fd = null; }
  const journalStat = safeFile(journal);
  if (journalStat.size > MAX_JOURNAL) throw new Error('Recording limit');
  const input = readFileSync(journal);
  const frames = [];
  let position = 0;
  let extent = 0;
  let latestArrival = 0;
  let truncated = false;
  while (position + 20 <= input.length) {
    if (input.readUInt32LE(position) !== MAGIC) { truncated = true; break; }
    const kind = input[position + 4];
    const start = input.readUInt32LE(position + 8);
    const arrival = input.readUInt32LE(position + 12);
    const length = input.readUInt32LE(position + 16);
    if (kind > 2 || length % 2 || start > MAX_SAMPLES || arrival > MAX_SAMPLES || length > 128000 || position + 20 + length > input.length || kind === 2 && length !== 0) { truncated = true; break; }
    const samples = length / 2;
    if (start + samples > MAX_SAMPLES) { truncated = true; break; }
    frames.push({ kind, start, samples, data: input.subarray(position + 20, position + 20 + length) });
    if (kind < 2) extent = Math.max(extent, start + samples);
    latestArrival = Math.max(latestArrival, arrival);
    position += 20 + length;
  }
  if (position !== input.length) truncated = true;
  // On recovery, never retain an unbounded model-output backlog that may not have played.
  const end = Math.min(extent, cutoff === null ? latestArrival : cutoff, MAX_SAMPLES);
  if (end <= 0 || frames.every((frame) => frame.kind === 2)) {
    parentPort.postMessage({ type: 'finished', absent: true, partial: truncated || failed });
    return;
  }
  const stereo = Buffer.alloc(end * 4);
  for (const frame of frames) {
    if (frame.kind === 2) {
      for (let sample = Math.min(frame.start, end); sample < end; sample += 1) stereo.writeInt16LE(0, sample * 4 + 2);
    } else {
      for (let sample = 0; sample < frame.samples && frame.start + sample < end; sample += 1) {
        stereo.writeInt16LE(frame.data.readInt16LE(sample * 2), (frame.start + sample) * 4 + frame.kind * 2);
      }
    }
  }
  const temporary = join(directory, 'audio.wav.tmp');
  const wav = join(directory, 'audio.wav');
  removeOwned(temporary);
  const outputFd = openSync(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { writeFully(outputFd, wavHeader(end)); writeFully(outputFd, stereo); fsyncSync(outputFd); } finally { closeSync(outputFd); }
  // Recovery may replace our previous WAV after interrupted conversion, never a symlink.
  safeFile(wav, true); renameSync(temporary, wav);
  let mp3 = false;
  if (safeFile(join(directory, 'audio.mp3'), true)) mp3 = true;
  else mp3 = await encode();
  parentPort.postMessage({ type: 'finished', durationSeconds: end / 8000, format: mp3 ? 'mp3' : 'wav', partial: truncated || failed });
}
try {
  safeDirectory();
  if (workerData.recover) {
    safeFile(journal); parentPort.postMessage({ type: 'ready' });
    await finish(null);
  } else {
    fd = openSync(journal, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    parentPort.postMessage({ type: 'ready' });
    parentPort.on('message', async (message) => {
      try {
        if (message.type === 'audio') {
          if (!finishing && !failed) {
            const pcm = decodeMuLaw(Buffer.from(message.base64, 'base64'));
            if (pcm.length > 128000 || message.start + pcm.length / 2 > MAX_SAMPLES) throw new Error('Recording limit');
            append(message.channel, message.start, message.arrival, pcm);
          }
          parentPort.postMessage({ type: 'ack', size: message.size });
        } else if (message.type === 'clear' && !finishing && !failed) append(2, message.at, message.at);
        else if (message.type === 'finish') await finish(message.cutoff);
      } catch { fail(); if (message.type === 'finish') parentPort.postMessage({ type: 'finish-error' }); }
    });
  }
} catch { fail(); parentPort.postMessage({ type: 'finish-error' }); }
