// Voice tickets in the browser: a recording (or an audio file) is decoded here to 16 kHz mono 16-bit PCM and
// sent as base64, so the server needs no audio tools. The server transcribes it with Whisper, locally.
export const MAX_SECONDS = 90;

export function canRecord() {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";
}

export async function audioBase64(blob) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx();
  let audio;
  try { audio = await ctx.decodeAudioData(await blob.arrayBuffer()); }
  catch { throw new Error("This browser cannot read that audio. Try a WAV or MP3 file."); }
  finally { ctx.close?.(); }
  if (audio.duration > MAX_SECONDS) throw new Error(`Keep a voice ticket under ${MAX_SECONDS} seconds.`);
  const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(audio.duration * 16000)), 16000);   // resamples and mixes down to mono
  const src = off.createBufferSource();
  src.buffer = audio; src.connect(off.destination); src.start();
  const f = (await off.startRendering()).getChannelData(0);
  const pcm = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) pcm[i] = Math.max(-1, Math.min(1, f[i])) * 32767;
  const bytes = new Uint8Array(pcm.buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
