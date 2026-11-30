/**
 * Gera uma amostra de cada voz do agente de ligação (mesma instrução de sotaque usada
 * nas ligações) e envia como nota de voz para um número de teste escolher a melhor.
 *   node voice/test/amostras-voz.mjs 5543999999999 marin coral shimmer
 */
import 'dotenv/config';
import WebSocket from 'ws';
import { execFileSync } from 'child_process';
import { writeFileSync, readFileSync, unlinkSync } from 'fs';
import { sendText, sendAudioMessage } from '../../services/whatsappApi.js';
import { VOICE_MODEL } from '../realtime.js';

const [to, ...vozes] = process.argv.slice(2);
const FRASE = 'Olá! Você está falando com a assistente virtual da Clínica Carijós. Posso te ajudar a marcar uma consulta, ver valores ou orçar exames, como raio-X de tórax ou eletrocardiograma. Como posso te ajudar hoje?';
const SOTAQUE = 'Fale SEMPRE em português do Brasil, com sotaque brasileiro natural de Belo Horizonte (mineiro leve). Tom caloroso e calmo de recepcionista de clínica, ritmo pausado e pronúncia clara. Nunca português de Portugal.';

function gerar(voice) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://api.openai.com/v1/realtime?model=${VOICE_MODEL}`, { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` } });
    const chunks = [];
    ws.on('open', () => ws.send(JSON.stringify({ type: 'session.update', session: { type: 'realtime', instructions: SOTAQUE, output_modalities: ['audio'], audio: { output: { format: { type: 'audio/pcm', rate: 24000 }, voice } } } })));
    ws.on('message', (raw) => {
      const ev = JSON.parse(raw);
      if (ev.type === 'session.updated') ws.send(JSON.stringify({ type: 'response.create', response: { instructions: `Diga exatamente, sem acrescentar nada: "${FRASE}"` } }));
      if (ev.type === 'response.output_audio.delta') chunks.push(Buffer.from(ev.delta, 'base64'));
      if (ev.type === 'response.done') { ws.close(); resolve(Buffer.concat(chunks)); }
      if (ev.type === 'error') { ws.close(); reject(new Error(ev.error?.message)); }
    });
    setTimeout(() => reject(new Error('timeout')), 30000);
  });
}

await sendText(to, `Amostras de voz para o atendimento por ligação (${vozes.length}). Ouça e responda com o nome da que preferir: ${vozes.join(', ')}.`);
for (const v of vozes) {
  const pcm = await gerar(v);
  const raw = `/tmp/amostra-${v}.pcm`, ogg = `/tmp/amostra-${v}.ogg`;
  writeFileSync(raw, pcm);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 's16le', '-ar', '24000', '-ac', '1', '-i', raw, '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', ogg]);
  await sendText(to, `Voz: ${v}`);
  await sendAudioMessage(to, readFileSync(ogg));
  unlinkSync(raw); unlinkSync(ogg);
  console.log('enviada', v, (pcm.length / 48000).toFixed(1) + 's');
}
process.exit(0);
