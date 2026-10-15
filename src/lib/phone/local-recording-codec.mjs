/** G.711 μ-law is decoded only in the recording worker, never on the live bridge. */
export function decodeMuLaw(bytes) {
  const pcm = Buffer.alloc(bytes.length * 2);
  for (let i = 0; i < bytes.length; i += 1) {
    const value = (~bytes[i]) & 255;
    const magnitude = (((value & 15) << 3) + 132) << ((value >> 4) & 7);
    pcm.writeInt16LE((value & 128) ? 132 - magnitude : magnitude - 132, i * 2);
  }
  return pcm;
}

export function wavHeader(samples) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples * 4, 4);
  header.write('WAVEfmt ', 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22);
  header.writeUInt32LE(8000, 24); header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(samples * 4, 40);
  return header;
}
