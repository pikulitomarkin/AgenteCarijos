import axios from 'axios';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { writeFile, readFile, unlink } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import 'dotenv/config';

const execFileAsync = promisify(execFile);
const OPENAI_TTS_URL = 'https://api.openai.com/v1/audio/speech';
const VOICE = process.env.OPENAI_TTS_VOICE || 'nova';
// gpt-4o-mini-tts é "steerable" (aceita instructions de sotaque/tom) — tts-1 não é.
const TTS_MODEL = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';
const TTS_INSTRUCTIONS = process.env.OPENAI_TTS_INSTRUCTIONS ||
  'Fale em português do Brasil, com um sotaque mineiro leve e natural (de Belo Horizonte), ' +
  'em tom caloroso, calmo e acolhedor, como uma recepcionista de clínica experiente. ' +
  'Fale em ritmo pausado e com pronúncia bem clara, sem pressa, para ficar fácil de entender numa nota de voz do WhatsApp.';

const MESES = 'janeiro|fevereiro|março|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro';

/**
 * Ajusta o texto antes de virar fala — o modelo às vezes escreve número com
 * zero à esquerda (ex: "03 de novembro"), que o TTS lê como "zero três" em
 * vez de "três". Também tira marcação markdown (**negrito**, bullets "- ")
 * que não faz sentido numa nota de voz e pode ser lida literalmente.
 */
function normalizeTextForSpeech(text) {
  return text
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/\*(.*?)\*/g, '$1')
    .replace(/^[-•]\s+/gm, '')
    .replace(new RegExp(`\\b0(\\d)(\\s+de\\s+(?:${MESES}))`, 'gi'), '$1$2')
    .replace(/\bdia\s+0(\d)\b/gi, 'dia $1');
}

/**
 * Gera áudio (voz) a partir de texto em português e retorna um Buffer
 * em OGG/Opus mono 16kHz — formato exigido pelo WhatsApp para a mensagem
 * ser renderizada como nota de voz nativa (bolha com waveform).
 */
export async function synthesizeSpeech(text) {
  const { data } = await axios.post(
    OPENAI_TTS_URL,
    { model: TTS_MODEL, voice: VOICE, input: normalizeTextForSpeech(text), instructions: TTS_INSTRUCTIONS, response_format: 'opus' },
    {
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      responseType: 'arraybuffer'
    }
  );

  return remuxToWhatsAppOgg(Buffer.from(data));
}

/**
 * Remuxa/normaliza o áudio via ffmpeg para o formato que o WhatsApp aceita
 * de forma confiável (ogg/opus, mono, 16kHz). Evita rejeição silenciosa
 * do lado da Meta por causa de container/sample rate divergente.
 * Bitrate em 48k (em vez de 32k) para reduzir artefato/distorção na voz.
 */
async function remuxToWhatsAppOgg(inputBuffer) {
  const tmpIn = path.join(tmpdir(), `${randomUUID()}.in`);
  const tmpOut = path.join(tmpdir(), `${randomUUID()}.ogg`);

  await writeFile(tmpIn, inputBuffer);
  try {
    await execFileAsync('ffmpeg', [
      '-y', '-i', tmpIn,
      '-ac', '1', '-ar', '16000',
      '-c:a', 'libopus', '-b:a', '48k', '-vbr', 'on', '-application', 'voip',
      tmpOut
    ]);
    return await readFile(tmpOut);
  } finally {
    await unlink(tmpIn).catch(() => {});
    await unlink(tmpOut).catch(() => {});
  }
}
