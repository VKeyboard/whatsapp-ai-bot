import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import os from 'os';
import path from 'path';
import ffmpegPath from 'ffmpeg-static';

const run = promisify(execFile);
const FF = process.env.FFMPEG_PATH || ffmpegPath || 'ffmpeg';
const tmp = (ext) => path.join(os.tmpdir(), 'wa' + Math.random().toString(36).slice(2) + ext);

async function ff(args) { await run(FF, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 64 * 1024 * 1024 }); }

// any audio container (ogg/opus voice note, m4a, mp3) -> raw PCM s16le mono 16k for the Live model
export async function toPcm16(buf, ext = '.ogg') {
  const i = tmp(ext), o = tmp('.s16le');
  try { fs.writeFileSync(i, buf); await ff(['-i', i, '-f', 's16le', '-ar', '16000', '-ac', '1', o]); return fs.readFileSync(o); }
  finally { fs.rmSync(i, { force: true }); fs.rmSync(o, { force: true }); }
}

// raw PCM s16le mono 24k (Live model output) -> ogg/opus voice note for WhatsApp
export async function pcm24ToOgg(pcm) {
  const i = tmp('.s16le'), o = tmp('.ogg');
  try { fs.writeFileSync(i, pcm); await ff(['-f', 's16le', '-ar', '24000', '-ac', '1', '-i', i, '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', o]); return fs.readFileSync(o); }
  finally { fs.rmSync(i, { force: true }); fs.rmSync(o, { force: true }); }
}

// raw PCM s16le mono 24k -> raw PCM s16le mono 16k (for call playback), simple linear resample
export function resample24to16(pcm) {
  const n = Math.floor(pcm.length / 4) * 3; // 24k -> 16k, 3 samples per 2 input samples
  const out = Buffer.alloc(n * 2);
  const inS = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.length / 2));
  const outS = new Int16Array(out.buffer, out.byteOffset, n);
  for (let j = 0; j < n; j++) {
    const t = (j * 2) / 3, k = Math.floor(t), f = t - k;
    const a = inS[k] || 0, b = inS[k + 1] === undefined ? a : inS[k + 1];
    outS[j] = (a + (b - a) * f) | 0;
  }
  return out;
}

export async function durationSeconds(buf, ext = '.ogg') {
  const i = tmp(ext);
  try { fs.writeFileSync(i, buf); const { stderr } = await run(FF, ['-hide_banner', '-i', i, '-f', 'null', '-'], { maxBuffer: 8 * 1024 * 1024 }).catch(e => ({ stderr: e.stderr || '' }));
    const m = /time=(\d+):(\d+):(\d+\.\d+)/.exec(stderr || ''); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0;
  } finally { fs.rmSync(i, { force: true }); }
}
