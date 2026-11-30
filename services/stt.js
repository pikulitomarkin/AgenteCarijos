import axios from 'axios';
import FormData from 'form-data';
import 'dotenv/config';

const OPENAI_STT_URL = 'https://api.openai.com/v1/audio/transcriptions';

/**
 * Transcreve um áudio (Buffer, formato ogg/opus como enviado pelo WhatsApp)
 * para texto em português usando Whisper (OpenAI).
 * Retorna string vazia em caso de falha — quem chama decide o fallback.
 */
export async function transcribeAudio(buffer) {
  const form = new FormData();
  form.append('file', buffer, { filename: 'audio.ogg', contentType: 'audio/ogg' });
  form.append('model', 'whisper-1');
  form.append('language', 'pt');

  try {
    const { data } = await axios.post(OPENAI_STT_URL, form, {
      headers: {
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        ...form.getHeaders()
      },
      maxBodyLength: Infinity
    });

    return (data.text || '').trim();
  } catch (error) {
    const detail = error.response?.data?.error || error.message;
    console.error('[stt] Falha na transcrição:', detail);
    return '';
  }
}
