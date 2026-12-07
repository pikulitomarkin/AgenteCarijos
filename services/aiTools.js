import { supabase } from './supabase.js';
import { phoneVariants, samePhone, canonicalLocal } from './phone.js';
import { orcarExames, codigoPreparo } from './exames.js';
import { gerarOrcamentoPdf, nomeArquivo, brl, resumoOrcamento } from './orcamentoPdf.js';
import { FORMAS_TABELA } from './precosExames.js';
import { sendDocument } from './whatsappApi.js';
import { transferirAtendente } from './atendimento.js';

/** Data/hora de hoje no fuso de Brasília (o servidor roda em UTC). */
function nowBRT() {
  const now = new Date();
  const date = now.toLocaleDateString('sv-SE', { timeZone: 'America/Sao_Paulo' });
  const [h, m] = now.toLocaleTimeString('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).split(':').map(Number);
  return { date, minutes: h * 60 + m };
}


function hhmm(t) {
  return String(t || '').substring(0, 5);
}

/** Mesmo algoritmo usado no agendamento online (PatientBooking.jsx) — mantém consistência. */
function buildFreeSlots(slot, appts, minMinutes = -1) {
  const [sh, sm] = slot.start_time.split(':').map(Number);
  const [eh, em] = slot.end_time.split(':').map(Number);
  let cur = sh * 60 + sm;
  const end = eh * 60 + em;
  const free = [];
  while (cur < end) {
    const h = String(Math.floor(cur / 60)).padStart(2, '0');
    const m = String(cur % 60).padStart(2, '0');
    const time = `${h}:${m}`;
    const booked = appts.some(a => hhmm(a.time) === time && a.status !== 'cancelado');
    if (!booked && cur > minMinutes) free.push(time);
    cur += slot.interval_minutes;
  }
  return free;
}

/** Remove acentos, deixa maiúsculo e tira títulos (Dr./Dra./Doutor...) — o paciente
 * quase sempre fala "Dra Francine", mas o cadastro guarda só "FRANCINE GUERRA DA CRUZ". */
function normalizeName(text) {
  return String(text || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/\b(DR|DRA|DOUTOR|DOUTORA)\b\.?/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Pacientes (e guias de convênio) costumam falar a profissão ("cardiologista",
 * "urologista") em vez do nome da especialidade cadastrada ("CARDIOLOGIA",
 * "UROLOGIA") — mapeia a forma profissional para a forma cadastrada. */
const SPECIALTY_SYNONYMS = {
  CARDIOLOGISTA: 'CARDIOLOGIA',
  UROLOGISTA: 'UROLOGIA',
  DERMATOLOGISTA: 'DERMATOLOGIA',
  ORTOPEDISTA: 'ORTOPEDIA',
  OFTALMOLOGISTA: 'OFTALMOLOGIA',
  PEDIATRA: 'PEDIATRIA',
  GINECOLOGISTA: 'GINECOLOGIA',
  NEUROLOGISTA: 'NEUROLOGIA',
  ENDOCRINOLOGISTA: 'ENDOCRINOLOGIA',
  FISIOTERAPEUTA: 'FISIOTERAPIA',
  GASTROENTEROLOGISTA: 'GASTROENTEROLOGIA',
  HEMATOLOGISTA: 'HEMATOLOGIA',
  ANGIOLOGISTA: 'ANGIOLOGIA',
  REUMATOLOGISTA: 'REUMATOLOGIA',
  MASTOLOGISTA: 'MASTOLOGIA',
  NEFROLOGISTA: 'NEFROLOGIA',
  PNEUMOLOGISTA: 'PNEUMOLOGIA',
  HEPATOLOGISTA: 'HEPATOLOGIA',
  PSICOLOGO: 'PSICOLOGIA',
  PSICOLOGA: 'PSICOLOGIA',
  NEUROPSICOLOGO: 'NEUROPSICOLOGIA',
  NEUROPSICOLOGA: 'NEUROPSICOLOGIA',
  OTORRINO: 'OTORRINOLARINGOLOGIA',
  OTORRINOLARINGOLOGISTA: 'OTORRINOLARINGOLOGIA',
  PSIQUIATRA: 'PSIQUIATRIA',
  NUTROLOGO: 'NUTRICIONISTA',
  NUTROLOGA: 'NUTRICIONISTA',
  CLINICO: 'CLINICO GERAL',
  CLINICA: 'CLINICO GERAL',
  'CLINICA GERAL': 'CLINICO GERAL',
  'CLINICO GERAL': 'CLINICO GERAL',
  NUTRICAO: 'NUTRICIONISTA',
  NUTRI: 'NUTRICIONISTA',
  PSICANALISE: 'PSICANALISTA',
  GASTRO: 'GASTROENTEROLOGIA',
  GASTROLOGISTA: 'GASTROENTEROLOGIA',
  ENDOCRINO: 'ENDOCRINOLOGIA',
  CARDIO: 'CARDIOLOGIA',
  NEURO: 'NEUROLOGIA',
  GINECO: 'GINECOLOGIA',
  DERMATO: 'DERMATOLOGIA',
  ORTOPEDICO: 'ORTOPEDIA',
  REUMATO: 'REUMATOLOGIA',
  OTORRINOLARINGO: 'OTORRINOLARINGOLOGIA',
  PNEUMO: 'PNEUMOLOGIA',
  NEFRO: 'NEFROLOGIA',
  PSIQUIATRICO: 'PSIQUIATRIA',
  FISIO: 'FISIOTERAPIA',
};

/** Especialidades cadastradas como médico que na verdade são EXAMES — o agente não
 * agenda exame (paciente deve ligar), então elas nunca entram como opção de consulta. */
const EXAM_SPECIALTIES = ['ULTRASSONOGRAFIA', 'ECOCARDIOGRAMA'];
export function isExamSpecialty(spec) {
  const n = normalizeName(spec);
  return EXAM_SPECIALTIES.some(e => n.startsWith(e));
}

const WEEKDAYS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
function weekday(dateISO) {
  const [y, m, d] = dateISO.split('-').map(Number);
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

function displaySpec(spec) {
  const n = normalizeName(spec);
  return n.charAt(0) + n.slice(1).toLowerCase();
}

// Catálogo da clínica (médicos × especialidades), lido do banco e cacheado por pouco
// tempo: entra no prompt para o agente saber o que existe, sem chutar.
let catalogCache = { at: 0, text: '' };
export async function getClinicCatalogText() {
  if (Date.now() - catalogCache.at < 5 * 60 * 1000 && catalogCache.text) return catalogCache.text;
  const { data, error } = await supabase
    .from('doctors')
    .select('full_name, specialty, specialties')
    .eq('active', true)
    .is('deleted_at', null)
    .order('full_name');
  if (error) throw error;
  const bySpec = new Map();
  const exams = new Set();
  for (const d of data || []) {
    for (const sp of doctorSpecs(d)) {
      if (!sp) continue;
      if (isExamSpecialty(sp)) { exams.add(displaySpec(sp)); continue; }
      const key = normalizeName(sp);
      if (!bySpec.has(key)) bySpec.set(key, []);
      bySpec.get(key).push(d.full_name.trim());
    }
  }
  const lines = [...bySpec.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sp, docs]) => `- ${displaySpec(sp)}: ${docs.join('; ')}`);
  const text = `CATÁLOGO ATUAL DA CLÍNICA (lido do sistema agora — é a lista COMPLETA; especialidade que não está aqui a clínica NÃO tem):\n${lines.join('\n')}` +
    (exams.size ? `\nExames realizados por profissionais cadastrados (${[...exams].join(', ')}): são EXAMES — informações e agendamento só por telefone.` : '');
  catalogCache = { at: Date.now(), text };
  return text;
}

/** Acha o convênio cadastrado mais provável para o que o paciente escreveu
 * ("metropax", "grupo zelo", "viver feliz"). Retorna { match } ou { options }. */
// Apelidos que os pacientes usam para convênios cadastrados com outro nome
// (vistos nas conversas: "Assembleia"/"Bancada dos Deputados" = ASLEMG).
const APELIDOS_CONVENIO = [
  [/\b(ASSEMBLEIA|ALMG|DEPUTADOS?)\b/, 'ASLEMG'],
  [/^ZELO$/, 'GRUPO ZELO'],
];
async function resolveInsurance(raw) {
  const apelido = APELIDOS_CONVENIO.find(([re]) => re.test(normalizeName(raw)));
  if (apelido) raw = apelido[1];
  const { data, error } = await supabase
    .from('insurances')
    .select('name, is_billable')
    .is('deleted_at', null);
  if (error) throw error;
  const list = data || [];
  const q = normalizeName(raw).replace(/\b(CONVENIO|PLANO|GRUPO|DE|DA|DO|SAUDE)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!q) return { options: [] };
  const exact = list.filter(i => normalizeName(i.name) === normalizeName(raw));
  if (exact.length) return { match: exact[0] };
  const tokens = q.split(' ').filter(t => t.length >= 3);
  const scored = list.map(i => {
    const n = normalizeName(i.name);
    const nTokens = n.split(' ');
    const hits = tokens.filter(t => nTokens.some(nt => nt === t || nt.startsWith(t) || (t.length >= 5 && fuzzyMatch(t, nt))));
    return { i, score: tokens.length ? hits.length / tokens.length : 0 };
  }).filter(x => x.score >= 1).map(x => x.i);
  if (scored.length === 1) return { match: scored[0] };
  return { options: scored.slice(0, 6).map(i => i.name) };
}
function normalizeSpecialty(text) {
  const base = normalizeName(text);
  return SPECIALTY_SYNONYMS[base] || base;
}

/** Distância de Levenshtein — usada para tolerar erro de digitação/transcrição
 * (ex: paciente fala/digita "fitomologista" quando quer dizer "oftalmologista"). */
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[m][n];
}
/** "Parecido o suficiente" — tolera até ~30% de caracteres diferentes (mínimo 1). */
function fuzzyMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length < 3 || b.length < 3) return false;
  const dist = levenshtein(a, b);
  return dist <= Math.max(1, Math.floor(Math.min(a.length, b.length) * 0.3));
}

function doctorSpecs(d) {
  return Array.isArray(d.specialties) && d.specialties.length > 0 ? d.specialties : [d.specialty];
}

/** Especialidade bate com a do médico — por sinônimo/substring, ou por digitação
 * próxima o bastante (fuzzy) quando isso falha. */
function specialtyMatchesStrict(doctorSpecialty, needleRaw) {
  const sp = normalizeSpecialty(doctorSpecialty);
  const needle = normalizeSpecialty(needleRaw);
  if (!sp || !needle) return false;
  if (sp === needle) return true;
  // Bate por palavra inteira (ex: "CLINICO GERAL" ~ "CLINICO"), nunca por pedaço de
  // palavra: "UROLOGIA" está dentro de "NEUROLOGIA" e isso já ofereceu urologista
  // para quem queria neurologista.
  const spWords = sp.split(' ');
  const needleWords = needle.split(' ');
  return needleWords.every(w => spWords.includes(w)) || spWords.every(w => needleWords.includes(w));
}
/** Tolerância a erro de digitação — só usada quando NADA bateu de forma exata. */
function specialtyMatchesFuzzy(doctorSpecialty, needleRaw) {
  const sp = normalizeSpecialty(doctorSpecialty);
  const needle = normalizeSpecialty(needleRaw);
  if (!sp || !needle || sp.length < 4 || needle.length < 4) return false;
  return levenshtein(sp, needle) <= Math.max(1, Math.floor(Math.min(sp.length, needle.length) * 0.3));
}
function specialtyMatches(doctorSpecialty, needleRaw) {
  return specialtyMatchesStrict(doctorSpecialty, needleRaw) || specialtyMatchesFuzzy(doctorSpecialty, needleRaw);
}
/** Especialidades do médico que batem com o que foi pedido: exato primeiro, fuzzy só se não houver exato. */
function matchingSpecs(doctor, needleRaw) {
  if (!needleRaw) return [];
  const specs = doctorSpecs(doctor);
  const strict = specs.filter(s => specialtyMatchesStrict(s, needleRaw));
  return strict.length > 0 ? strict : specs.filter(s => specialtyMatchesFuzzy(s, needleRaw));
}

async function findDoctors({ medico_nome, especialidade }) {
  const { data, error } = await supabase
    .from('doctors')
    .select('id, full_name, specialty, specialties')
    .eq('active', true)
    .is('deleted_at', null);
  if (error) throw error;
  let list = data || [];

  if (medico_nome) {
    const tokens = normalizeName(medico_nome).split(' ').filter(Boolean);
    let nameMatches = list.filter(d => {
      const name = normalizeName(d.full_name);
      return tokens.every(t => name.includes(t));
    });
    // Fallback fuzzy: erro de digitação/transcrição em parte do nome (ex: "Simão" por
    // "Siman") — aceita se a maioria dos tokens bater com folga, em vez de exigir 100%.
    if (nameMatches.length === 0 && tokens.length > 0) {
      nameMatches = list.filter(d => {
        const nameTokens = normalizeName(d.full_name).split(' ').filter(Boolean);
        const hits = tokens.filter(t => nameTokens.some(nt => nt.includes(t) || fuzzyMatch(t, nt)));
        return hits.length >= Math.ceil(tokens.length * 0.6);
      });
    }
    list = nameMatches;
  }

  if (especialidade) {
    // Exato primeiro; tolerância a erro de digitação só se ninguém bater exatamente.
    let bySpec = list.filter(d => doctorSpecs(d).some(s => specialtyMatchesStrict(s, especialidade)));
    if (bySpec.length === 0) bySpec = list.filter(d => doctorSpecs(d).some(s => specialtyMatchesFuzzy(s, especialidade)));
    // Nunca deixa uma especialidade mal preenchida/digitada anular um médico já
    // encontrado pelo nome — o nome é um sinal muito mais forte que a especialidade.
    if (bySpec.length > 0 || !medico_nome) list = bySpec;
  }

  return list;
}

// ── Disponibilidade para o CRM (disparador e follow-up) ──────────────────────────────
// Mesma lógica de consultar_horarios_disponiveis: schedule_slots do médico com data válida,
// consultas não excluídas e buildFreeSlots (cancelado libera o horário; hoje, só a partir de
// agora + 30 min). Não muda nada nas ferramentas do agente.

/** Horários livres de um médico por dia, entre duas datas (inclusive). → [{ data, livres:[HH:MM] }] */
export async function horariosLivresPorDia(doctorId, inicio, fim, { hoje, agoraMin } = {}) {
  const now = nowBRT();
  const today = hoje || now.date;
  const nowMin = agoraMin ?? now.minutes;
  const start = inicio > today ? inicio : today;
  if (!doctorId || !fim || start > fim) return [];
  const { data: rawSlots, error } = await supabase
    .from('schedule_slots')
    .select('doctor_id, date, start_time, end_time, interval_minutes')
    .eq('doctor_id', doctorId)
    .gte('date', start)
    .lte('date', fim)
    .order('date')
    .order('start_time')
    .limit(200);
  if (error) throw error;
  const slots = (rawSlots || []).filter(s => /^\d{4}-\d{2}-\d{2}$/.test(s.date || ''));
  const apptsPorDia = new Map();
  const porDia = new Map();
  for (const slot of slots) {
    if (!apptsPorDia.has(slot.date)) {
      const { data: appts } = await supabase
        .from('appointments')
        .select('time, status')
        .eq('doctor_id', doctorId)
        .eq('date', slot.date)
        .is('deleted_at', null);
      apptsPorDia.set(slot.date, appts || []);
    }
    const free = buildFreeSlots(slot, apptsPorDia.get(slot.date), slot.date === today ? nowMin + 30 : -1);
    if (!porDia.has(slot.date)) porDia.set(slot.date, new Set());
    free.forEach(t => porDia.get(slot.date).add(t));
  }
  return [...porDia.entries()]
    .map(([data, set]) => ({ data, livres: [...set].sort() }))
    .filter(d => d.livres.length > 0)
    .sort((a, b) => a.data.localeCompare(b.data));
}

/** Quantidade de horários livres do médico na semana (regra das vagas mínimas do CRM). */
export async function contarVagasLivres(doctorId, inicio, fim, opts = {}) {
  const dias = await horariosLivresPorDia(doctorId, inicio, fim, opts);
  return dias.reduce((s, d) => s + d.livres.length, 0);
}

/** Médico ativo pelo nome ("Dra. Rachel Mattos"): só devolve quando o nome é inequívoco. */
export async function resolverMedicoPorNome(nome) {
  if (!String(nome || '').trim()) return null;
  const docs = (await findDoctors({ medico_nome: nome })).filter(d => !doctorSpecs(d).every(isExamSpecialty));
  return docs.length === 1 ? docs[0] : null;
}

// Status 'faltou' (migração 013): a recepção registrou a falta. A consulta continua ocupando o
// horário e o registro não pode ser desfeito pelo agente (confirmar/remarcar/cancelar).
const STATUS_FALTOU = 'faltou';
const ERRO_FALTOU = 'Essa consulta já passou e ficou registrada como falta; ela não pode ser confirmada, remarcada nem cancelada. Se a pessoa quiser, ofereça marcar uma NOVA consulta (consultar_horarios_disponiveis e marcar_consulta).';

export const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'listar_especialidades_medicos',
      description: 'Lista, direto do sistema, as especialidades da clínica e os médicos de cada uma. Use para responder "quais especialidades vocês têm", "tem X?" ou "quem atende X".',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'listar_convenios_aceitos',
      description: 'Lista os convênios/planos de saúde aceitos pela clínica.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultar_valor_consulta',
      description: 'Consulta o valor de uma consulta para uma especialidade, com um médico específico (opcional) e convênio (ou "Particular" para pagamento sem convênio). Médicos da mesma especialidade podem ter valores diferentes.',
      parameters: {
        type: 'object',
        properties: {
          especialidade: { type: 'string', description: 'Nome da especialidade médica — ex: Ortopedia, Cardiologia, Clínico Geral. NUNCA coloque "Particular" aqui, isso vai em convenio.' },
          medico_nome: { type: 'string', description: 'Nome do médico, se o paciente especificou. Opcional.' },
          convenio: { type: 'string', description: 'Nome do convênio, ou "Particular" se o paciente não tem convênio/paga direto.' },
        },
        required: ['especialidade', 'convenio'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'consultar_horarios_disponiveis',
      description: 'Consulta no sistema os horários livres de um médico (ou de todos os médicos de uma especialidade), a partir de uma data. Retorna, por médico e por dia (com o dia da semana), a quantidade de horários livres e uma amostra dos horários de manhã e de tarde. Use os filtros periodo/apos_horario quando o paciente pedir "à tarde", "depois das 14h", "mais cedo" etc. É obrigatório informar médico ou especialidade.',
      parameters: {
        type: 'object',
        properties: {
          medico_nome: { type: 'string', description: 'Nome do médico. Opcional se informar especialidade.' },
          especialidade: { type: 'string', description: 'Especialidade desejada. Opcional se informar médico.' },
          periodo: { type: 'string', enum: ['manha', 'tarde', 'qualquer'], description: 'Filtrar por período do dia (manhã = antes das 12h). Padrão: qualquer.' },
          apos_horario: { type: 'string', description: 'Só horários a partir deste (HH:MM). Ex: paciente pede "depois das 14h" → "14:00".' },
          antes_horario: { type: 'string', description: 'Só horários antes deste (HH:MM).' },
          data_inicio: { type: 'string', description: 'Data a partir da qual buscar, formato YYYY-MM-DD. Se o paciente pedir uma data/dia específico (ex: "dia 4 de novembro", "semana que vem", "amanhã"), USE essa data aqui — nunca ignore e busque a partir de hoje se o paciente pediu outra data. Se o paciente não especificar, use a data de hoje.' },
        },
        required: ['data_inicio'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'buscar_consultas_paciente',
      description: 'Busca as consultas futuras já marcadas para o paciente da conversa atual (pelo telefone). Use antes de remarcar ou cancelar, para saber o ID da consulta certa.',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'marcar_consulta',
      description: 'Marca uma nova consulta para o paciente da conversa atual. SÓ chame depois que o paciente confirmar explicitamente médico, data, horário, convênio e nome completo.',
      parameters: {
        type: 'object',
        properties: {
          paciente_nome: { type: 'string', description: 'Nome completo do paciente' },
          medico_nome: { type: 'string', description: 'Nome do médico escolhido' },
          especialidade: { type: 'string', description: 'Especialidade (necessário quando o médico atende mais de uma)' },
          data: { type: 'string', description: 'Data no formato YYYY-MM-DD' },
          horario: { type: 'string', description: 'Horário no formato HH:MM' },
          convenio: { type: 'string', description: 'Nome do convênio, ou "Particular"' },
          observacao: { type: 'string', description: 'Recado para a recepção (opcional). Ex: "Paciente informou convênio Cenbréia (não cadastrado) — conferir desconto na chegada".' },
        },
        required: ['paciente_nome', 'medico_nome', 'data', 'horario', 'convenio'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remarcar_consulta',
      description: 'Remarca (troca data/horário de) uma consulta existente do paciente. Use buscar_consultas_paciente antes para saber o appointment_id certo. SÓ chame depois do paciente confirmar a nova data/horário.',
      parameters: {
        type: 'object',
        properties: {
          appointment_id: { type: 'string', description: 'ID da consulta a ser remarcada (vem de buscar_consultas_paciente)' },
          nova_data: { type: 'string', description: 'Nova data no formato YYYY-MM-DD' },
          novo_horario: { type: 'string', description: 'Novo horário no formato HH:MM' },
          paciente_nome: { type: 'string', description: 'Nome completo do paciente — só quando a consulta foi achada por buscar_consulta_por_nome (marcada com outro telefone).' },
        },
        required: ['appointment_id', 'nova_data', 'novo_horario'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancelar_consulta',
      description: 'Cancela uma consulta existente do paciente. Use buscar_consultas_paciente antes para saber o appointment_id certo. SÓ chame depois do paciente confirmar explicitamente que quer cancelar.',
      parameters: {
        type: 'object',
        properties: {
          appointment_id: { type: 'string', description: 'ID da consulta a ser cancelada' },
          paciente_nome: { type: 'string', description: 'Nome completo do paciente — só quando a consulta foi achada por buscar_consulta_por_nome (marcada com outro telefone).' },
        },
        required: ['appointment_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'orcar_exames',
      description: 'Consulta a TABELA DE EXAMES da clínica: Raio-X por região do corpo, Eletrocardiograma, Eletroencefalograma, Espirometria, Prova de função pulmonar e LABORATÓRIO (exames de sangue, urina e fezes: hemograma, glicose, TSH, TGO/TGP, colesterol, urina rotina/EAS, parasitológico/EPF, vitaminas etc.). Traz o valor de cada exame (imagem/complementares: convênio ou particular, mesmo valor em qualquer forma de pagamento; laboratório: sempre tabela particular, com o valor de cada forma de pagamento), o total, os totais por forma de pagamento, o DESCONTO máximo da regra, o preparo (P1–P4 e os do laboratório: jejum, urina, fezes...) e como é o atendimento (sem agendamento, ordem de chegada; coleta do laboratório de segunda a sábado, 7h às 10h). Use para orçamento, preparo ou dúvida sobre esses exames, inclusive com a lista lida de um pedido médico enviado em foto. Exames fora da tabela (ultrassom, tomografia, ressonância, ecocardiograma, mamografia etc.) voltam em "fora_da_tabela".',
      parameters: {
        type: 'object',
        properties: {
          exames: { type: 'array', items: { type: 'string' }, description: 'Um item por exame, como o paciente escreveu ou como está no pedido médico (ex: ["RX tórax PA e perfil", "Eletrocardiograma", "hemograma", "TSH"]). Pode incluir o código TUSS.' },
          convenio: { type: 'string', description: 'Nome do convênio do paciente, ou "Particular". Se o paciente ainda não disse, omita — a resposta traz os dois valores de Raio-X/complementares (laboratório é sempre particular).' },
        },
        required: ['exames'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'enviar_orcamento_pdf',
      description: 'Gera o PDF do orçamento de exames no modelo da clínica (nome do paciente, data, exames com valores, total por forma de pagamento, desconto máximo da regra, preparo e horários) e ENVIA no WhatsApp do paciente. OBRIGATÓRIO para concluir todo pedido de orçamento/valor de exames da tabela (Raio-X, complementares e laboratório): chame depois de já ter informado os valores (orcar_exames) e de resolver os ambíguos com o paciente. Os valores são recalculados pela tabela. Não serve para exames fora da tabela.',
      parameters: {
        type: 'object',
        properties: {
          exames: { type: 'array', items: { type: 'string' }, description: 'Os exames do orçamento, de preferência com o nome exato que veio em orcar_exames (campo "exame"). Ambíguos: só a opção que o paciente confirmou.' },
          nome_paciente: { type: 'string', description: 'Nome completo do paciente (pode ser diferente de quem está falando).' },
          convenio: { type: 'string', description: 'Nome do convênio, ou "Particular" (padrão).' },
        },
        required: ['exames', 'nome_paciente'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'registrar_numero_errado',
      description: 'Registra que este WhatsApp NÃO é do paciente para quem a clínica mandou a mensagem/lembrete (ex: "não sou a Adriana", "mandaram para a pessoa errada", "não conheço esse paciente"). A recepção é avisada para corrigir o cadastro.',
      parameters: {
        type: 'object',
        properties: {
          observacao: { type: 'string', description: 'O que a pessoa disse, resumido (ex: "disse que não é Adriana").' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'confirmar_consulta',
      description: 'Confirma a presença do paciente em uma consulta que JÁ está marcada (ex: ele responde "confirmo" ao lembrete). NUNCA use marcar_consulta para isso. Use buscar_consultas_paciente antes para achar o appointment_id.',
      parameters: {
        type: 'object',
        properties: {
          appointment_id: { type: 'string', description: 'ID da consulta a ser confirmada (vem de buscar_consultas_paciente)' },
          paciente_nome: { type: 'string', description: 'Nome completo do paciente — só quando a consulta foi achada por buscar_consulta_por_nome (marcada com outro telefone).' },
        },
        required: ['appointment_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'alterar_convenio_consulta',
      description: 'Troca o convênio (ou passa para particular) de uma consulta que JÁ está marcada, sem mudar médico, data ou horário. Use quando o paciente marcou como particular e depois informa o convênio, ou vice-versa. Use buscar_consultas_paciente (ou buscar_consulta_por_nome) antes para achar o appointment_id. SÓ chame depois do paciente confirmar.',
      parameters: {
        type: 'object',
        properties: {
          appointment_id: { type: 'string', description: 'ID da consulta' },
          convenio: { type: 'string', description: 'Nome do convênio como o paciente falou, ou "Particular"' },
          paciente_nome: { type: 'string', description: 'Nome completo do paciente — só quando a consulta foi achada por buscar_consulta_por_nome (marcada com outro telefone).' },
        },
        required: ['appointment_id', 'convenio'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'buscar_consulta_por_nome',
      description: 'Procura consultas FUTURAS pelo NOME COMPLETO do paciente, para quando buscar_consultas_paciente não achou nada pelo telefone (a consulta foi marcada com outro número). Peça o nome completo do paciente e, se puder, a data ou o médico. Só retorna consultas cujo nome bate exatamente.',
      parameters: {
        type: 'object',
        properties: {
          nome_completo: { type: 'string', description: 'Nome completo do paciente (nome e sobrenome)' },
          data: { type: 'string', description: 'Data da consulta YYYY-MM-DD, se o paciente souber' },
          medico: { type: 'string', description: 'Nome do médico, se o paciente souber' },
        },
        required: ['nome_completo'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'transferir_atendente',
      description: 'Passa a conversa para uma atendente HUMANA da equipe (a IA para de responder até a equipe devolver). Use SÓ quando: o paciente pedir atendente/humano/pessoa; pedido de desconto em consulta, ou em exames MAIOR que o máximo da regra (o máximo da regra você mesma informa, vem em orcar_exames); reembolso, nota fiscal, documentos ou reclamação; ou paciente frustrado/repetindo sem solução. NÃO use para convênio não cadastrado, dia sem vaga, consulta não achada pelo telefone ou informação que falta — essas têm ferramentas e regras próprias. Antes, avise o paciente em uma frase. Na ligação, registra o pedido para a equipe retornar o contato pelo WhatsApp.',
      parameters: {
        type: 'object',
        properties: {
          motivo: { type: 'string', description: 'Por que está transferindo, curto (ex: "pediu atendente", "dúvida sobre reembolso", "frustrado: não achou horário").' },
          resumo: { type: 'string', description: 'Resumo em 1-2 frases do que o paciente quer e do que já foi feito, para a atendente continuar sem perguntar de novo (inclua nome, médico, convênio, datas citadas).' },
        },
        required: ['motivo', 'resumo'],
      },
    },
  },
];

/**
 * Executa a tool chamada pelo modelo. patientPhone/patientName vêm da conversa (nunca do modelo).
 * conversationId só existe no chat; a ligação (voice/) não tem conversa aberta → canal 'voz'.
 */
const ehParticular = (conv) => !conv || /^(PARTICULAR|SEM CONVENIO|NENHUM|NAO TENHO)$/.test(normalizeName(conv));

/** Convênio informado para exames → valor de convênio (cadastrado) ou particular. */
async function resolverConvenioExame(conv) {
  if (ehParticular(conv)) return { usaConvenio: false };
  const ins = await resolveInsurance(conv);
  if (ins.match) return { usaConvenio: true, convenioNome: ins.match.name };
  if (ins.options?.length) return { retorno: { aviso: `"${conv}" bate com mais de um convênio cadastrado. Pergunte qual é.`, opcoes: ins.options } };
  return { usaConvenio: false, aviso: `O convênio "${conv}" não está cadastrado na clínica: informe o valor particular e diga que a recepção confirma no dia se há valor de convênio.` };
}

/**
 * Pedido só de laboratório: o laboratório é sempre pela tabela particular, então não precisa
 * resolver o convênio (nem perguntar "convênio ou particular?").
 */
function soLaboratorio(lista) {
  const previa = orcarExames(lista);
  const todos = [...previa.itens, ...(previa.ambiguos || []).flatMap(a => a.opcoes)];
  return todos.length > 0 && todos.every(i => i.tipo === 'Laboratório');
}
const AVISO_LAB_CONVENIO = 'Laboratório: valores da tabela particular. A cobertura do convênio para os exames de laboratório é confirmada na recepção.';

// Evita mandar o mesmo PDF duas vezes seguidas (o modelo às vezes repete a chamada).
const pdfsEnviados = new Map(); // chave → timestamp
const PDF_REPETIDO_MS = 10 * 60 * 1000;

async function enviarOrcamentoPdf(args, { patientPhone, patientName }) {
  if (!patientPhone) return { erro: 'Sem o telefone do paciente: não dá para enviar o PDF.' };
  const lista = (Array.isArray(args.exames) ? args.exames : [args.exames]).map(e => String(e || '').trim()).filter(Boolean);
  if (!lista.length) return { erro: 'Informe os exames do orçamento.' };
  const nome = String(args.nome_paciente || '').trim() || patientName || '';
  if (!nome) return { erro: 'Pergunte o nome completo do paciente antes de enviar o PDF.' };
  const conv = String(args.convenio || '').trim();
  let rc = { usaConvenio: false };
  if (!soLaboratorio(lista)) {
    rc = await resolverConvenioExame(conv);
    if (rc.retorno) return rc.retorno;
  }
  const orc = orcarExames(lista, { convenio: rc.usaConvenio });
  if (!orc.itens.length) return { erro: 'Nenhum desses exames foi encontrado na tabela; nada foi enviado. Confira os nomes com orcar_exames.', ambiguos: orc.ambiguos, nao_encontrados: orc.nao_encontrados, fora_da_tabela: orc.fora_da_tabela };
  const itens = orc.itens.map(i => ({
    exame: i.exame, tipo: i.tipo, valor: i.valor_aplicado ?? null, preparo: codigoPreparo(i.preparo),
    // Laboratório: valor de cada forma de pagamento (imagem/complementares: valor único).
    precos: i.valores_por_forma ? FORMAS_TABELA.map(f => i.valores_por_forma[f]) : undefined,
  }));
  const temLab = itens.some(i => i.precos);
  const avisos = temLab && !ehParticular(conv) ? [AVISO_LAB_CONVENIO] : [];
  const naoIncluidos = [...(orc.ambiguos || []).map(a => a.pedido), ...(orc.nao_encontrados || []), ...(orc.fora_da_tabela || [])];
  const chave = `${patientPhone}|${nome}|${rc.usaConvenio}|${itens.map(i => i.exame).sort().join(';')}`;
  if (Date.now() - (pdfsEnviados.get(chave) || 0) < PDF_REPETIDO_MS) return { sucesso: true, ja_enviado: true, obs: 'Este mesmo orçamento já foi enviado em PDF há pouco; não reenvie.' };
  const pagamento = rc.usaConvenio
    ? `Convênio ${rc.convenioNome} (valores de convênio${temLab ? ' para Raio-X/ECG/EEG/espirometria; laboratório pela tabela particular' : ''})`
    : 'Particular';
  const resumo = resumoOrcamento(itens);
  try {
    const pdf = await gerarOrcamentoPdf({ paciente: nome, pagamento, itens, naoIncluidos, avisos });
    const arquivo = nomeArquivo(nome);
    // Testes (tests/casos-agente.mjs): ORCAMENTO_PDF_TESTE_DIR grava o PDF em vez de mandar pelo WhatsApp.
    if (process.env.ORCAMENTO_PDF_TESTE_DIR) {
      const { mkdirSync, writeFileSync } = await import('fs');
      mkdirSync(process.env.ORCAMENTO_PDF_TESTE_DIR, { recursive: true });
      writeFileSync(`${process.env.ORCAMENTO_PDF_TESTE_DIR}/${patientPhone}-${arquivo}`, pdf);
    } else {
      await sendDocument(patientPhone, pdf, arquivo, `Orçamento de exames – ${nome}`);
    }
    pdfsEnviados.set(chave, Date.now());
    return {
      sucesso: true, arquivo, paciente: nome, pagamento,
      exames_no_pdf: itens.map(i => `${i.exame}: ${i.valor == null ? 'valor a confirmar' : brl(i.valor)}${i.precos ? ' (dinheiro/PIX)' : ''}`),
      total_dinheiro_pix: brl(resumo.total),
      formas_pagamento: temLab
        ? resumo.formas.map(f => `${f.forma}: ${brl(f.valor)}${f.parcela ? ` (2x de ${brl(f.parcela)})` : ''}`)
        : 'mesmo valor em qualquer forma de pagamento',
      desconto_na_recepcao: resumo.desconto_max_pct > 0
        ? `até ${resumo.desconto_max_pct}% (está no PDF: "${resumo.linha_desconto}")`
        : 'sem desconto pela regra (o desconto começa em orçamentos acima de R$ 100,00 em dinheiro/PIX)',
      nao_incluidos: naoIncluidos.length ? naoIncluidos : undefined,
      aviso: [rc.aviso, ...avisos].filter(Boolean).join(' ') || undefined,
    };
  } catch (e) {
    const code = e.response?.data?.error?.code;
    console.error('[orcamento-pdf] falha:', e.response?.data?.error?.message || e.message);
    if (code === 131047) return { erro: 'O WhatsApp não deixou enviar o PDF agora (fora da janela de 24 h). Peça para a pessoa mandar um "oi" aqui no chat que o orçamento é enviado.' };
    return { erro: 'Não consegui enviar o PDF agora. Passe os valores por mensagem e diga que a recepção pode enviar o orçamento.' };
  }
}

/**
 * Consulta que esta conversa pode alterar: do telefone da conversa, OU achada por nome
 * (buscar_consulta_por_nome) quando o paciente informa o nome completo exato do cadastro
 * (consulta marcada com outro telefone).
 */
async function consultaDoPaciente(appointmentId, patientPhone, pacienteNome, campos) {
  const { data: appt, error } = await supabase
    .from('appointments')
    .select(`${campos}, patient_phone, patient_name`)
    .eq('id', appointmentId)
    .is('deleted_at', null)
    .maybeSingle();
  if (error || !appt) return null;
  if (samePhone(appt.patient_phone, patientPhone)) return appt;
  const nome = normalizeName(pacienteNome || '');
  if (nome.split(' ').filter(Boolean).length >= 2 && nome === normalizeName(appt.patient_name || '')) return appt;
  return null;
}
const ERRO_NAO_ACHOU = 'Consulta não encontrada para esse telefone. Se foi marcada com outro número, peça o nome completo do paciente e use buscar_consulta_por_nome.';

export async function executeTool(name, args, { patientPhone, patientName, conversationId, canal }) {
  switch (name) {
    case 'transferir_atendente':
      return transferirAtendente(args, { patientPhone, patientName, conversationId, canal: canal || (conversationId ? 'chat' : 'voz') });

    case 'listar_especialidades_medicos': {
      const { data, error } = await supabase
        .from('doctors')
        .select('full_name, specialty, specialties')
        .eq('active', true)
        .is('deleted_at', null)
        .order('full_name');
      if (error) throw error;
      const bySpec = new Map();
      for (const d of data || []) {
        for (const sp of doctorSpecs(d)) {
          if (!sp) continue;
          const key = normalizeName(sp);
          if (!bySpec.has(key)) bySpec.set(key, { especialidade: displaySpec(sp), tipo: isExamSpecialty(sp) ? 'exame (só por telefone)' : 'consulta', medicos: [] });
          bySpec.get(key).medicos.push(d.full_name.trim());
        }
      }
      return [...bySpec.values()].sort((a, b) => a.especialidade.localeCompare(b.especialidade));
    }

    case 'listar_convenios_aceitos': {
      const { data, error } = await supabase
        .from('insurances')
        .select('name')
        .is('deleted_at', null)
        .order('name');
      if (error) throw error;
      return data.map(i => i.name);
    }

    case 'consultar_valor_consulta': {
      const { especialidade, medico_nome, convenio } = args;
      if (!convenio?.trim()) {
        return { erro: 'Faltou informar o convênio. Pergunte ao paciente se tem convênio (qual) ou prefere particular antes de consultar o valor.' };
      }
      // Trava de segurança: ambiguidade checada SÓ pelo nome, ignorando a especialidade
      // informada — ela pode ter sido adivinhada pelo próprio modelo pra "desempatar"
      // um nome homônimo (ex: "Bruna" bate com ginecologista E nutricionista).
      if (medico_nome) {
        const nameOnlyMatches = await findDoctors({ medico_nome });
        const uniqueNameOnlyNames = [...new Set(nameOnlyMatches.map(d => d.full_name.trim()))];
        if (uniqueNameOnlyNames.length > 1) {
          return {
            aviso: 'Esse nome bate com mais de um médico diferente. Pergunte ao paciente qual deles é (nome completo) antes de informar o valor — não escolha pela especialidade informada, pergunte diretamente.',
            opcoes: uniqueNameOnlyNames,
          };
        }
      }

      const doctors = await findDoctors({ medico_nome, especialidade });
      if (doctors.length === 0) return { erro: 'Médico/especialidade não encontrado.' };

      let isParticular = /^(PARTICULAR|SEM CONVENIO|NENHUM|NAO TENHO)$/.test(normalizeName(convenio));
      let convenioNome = convenio;
      let insuranceRow = null;
      if (!isParticular) {
        const ins = await resolveInsurance(convenio);
        if (!ins.match) {
          return ins.options?.length
            ? { aviso: `"${convenio}" bate com mais de um convênio cadastrado. Pergunte ao paciente qual é.`, opcoes: ins.options }
            : { erro: `O convênio "${convenio}" não está cadastrado na clínica. Diga isso ao paciente com cuidado (pode ter sido digitado diferente) e ofereça o valor particular ou que ele confirme o nome do convênio; em caso de dúvida, ligar para (31) 3222-1000.` };
        }
        insuranceRow = ins.match;
        convenioNome = ins.match.name;
      }
      // Convênios "não faturados" (pagos na hora, ex: clubes de desconto/funerárias) têm
      // valor por médico, igual Particular — só os faturados usam o valor fixo por especialidade.
      // Mesma regra usada no agendamento manual/online (AppointmentForm/PatientBooking).
      let isNonBillable = isParticular || insuranceRow?.is_billable === false;

      const results = [];
      let ambiguous = false;
      for (const doc of doctors) {
        const specs = doctorSpecs(doc);
        const matched = matchingSpecs(doc, especialidade);
        // Se a especialidade não foi informada (ou não bateu com nenhuma do médico),
        // NUNCA adivinha uma só — consulta o valor de TODAS as especialidades dele,
        // porque o mesmo médico pode cobrar valores diferentes em cada uma.
        const specsToQuery = matched.length > 0 ? matched : specs;
        if (matched.length === 0 && specs.length > 1) ambiguous = true;

        for (const spec of specsToQuery) {
          if (isNonBillable) {
            const { data } = await supabase
              .from('doctor_fees')
              .select('value')
              .eq('doctor_id', doc.id)
              .eq('specialty', spec.toUpperCase())
              .eq('category', isParticular ? 'particular' : 'convenio_a_vista')
              .eq('payment_method', 'dinheiro')
              .is('deleted_at', null)
              .maybeSingle();
            if (data) results.push({ medico: doc.full_name, especialidade: spec, convenio: isParticular ? 'Particular' : convenioNome, valor: data.value });
          } else {
            const { data } = await supabase
              .from('consultation_fees')
              .select('value')
              .ilike('specialty', spec)
              .ilike('insurance_name', convenioNome)
              .is('deleted_at', null)
              .maybeSingle();
            if (data) results.push({ medico: doc.full_name, especialidade: spec, convenio: convenioNome, valor: data.value });
          }
        }
      }
      if (results.length === 0) return { erro: `O convênio ${convenioNome} está cadastrado, mas não há valor cadastrado para essa especialidade/médico. Não invente valor: oriente a confirmar pelo telefone (31) 3222-1000.` };
      if (ambiguous) {
        return {
          aviso: 'Este médico atende mais de uma especialidade e os valores são DIFERENTES para cada uma. Pergunte ao paciente qual especialidade ele precisa antes de informar o valor definitivo ou marcar a consulta.',
          opcoes: results,
        };
      }
      return results;
    }

    case 'consultar_horarios_disponiveis': {
      const { medico_nome, especialidade, data_inicio, periodo, apos_horario, antes_horario } = args;
      if (!medico_nome?.trim() && !especialidade?.trim()) {
        return { erro: 'Informe o médico ou a especialidade. Pergunte ao paciente qual especialidade/médico ele quer antes de buscar horários — nunca ofereça horários de um médico qualquer.' };
      }
      if (especialidade && isExamSpecialty(especialidade)) {
        return { erro: 'Isso é EXAME. Não ofereça horário: oriente o paciente a ligar para (31) 3222-1000.' };
      }
      let doctors = await findDoctors({ medico_nome, especialidade });
      doctors = doctors.filter(d => !doctorSpecs(d).every(isExamSpecialty));
      if (doctors.length === 0) return { erro: 'Médico/especialidade não encontrado no cadastro da clínica. Confira o catálogo da clínica e diga ao paciente o que existe — não invente.' };
      const doctorIds = doctors.map(d => d.id);
      const { date: today, minutes: nowMin } = nowBRT();
      // Usa a data pedida pelo paciente quando válida e não é no passado; senão cai em hoje.
      const startDate = /^\d{4}-\d{2}-\d{2}$/.test(data_inicio || '') && data_inicio >= today ? data_inicio : today;

      const toMin = (t) => { const m = /^(\d{1,2}):?(\d{2})?/.exec(String(t || '')); return m ? Number(m[1]) * 60 + Number(m[2] || 0) : null; };
      let minMin = toMin(apos_horario);
      let maxMin = toMin(antes_horario);
      if (periodo === 'manha') maxMin = Math.min(maxMin ?? 12 * 60, 12 * 60);
      if (periodo === 'tarde') minMin = Math.max(minMin ?? 12 * 60, 12 * 60);

      const { data: rawSlots, error } = await supabase
        .from('schedule_slots')
        .select('doctor_id, date, start_time, end_time, interval_minutes')
        .in('doctor_id', doctorIds)
        .gte('date', startDate)
        .order('date')
        .order('start_time')
        .limit(80);
      if (error) throw error;
      // Datas malformadas (ano com dígitos a mais, erro de digitação em cadastro antigo)
      // nunca devem ser oferecidas ao paciente — mesmo "no futuro", são lixo de dados.
      const slots = (rawSlots || []).filter(s => /^\d{4}-\d{2}-\d{2}$/.test(s.date || ''));

      // Agrupa por médico + dia: o paciente pensa em "dia" e "manhã/tarde", não numa lista
      // dos 10 primeiros horários (que vinham todos da manhã de um único dia e faziam o
      // agente dizer que "não tinha à tarde").
      const groups = new Map();
      for (const slot of slots) {
        const key = `${slot.doctor_id}|${slot.date}`;
        if (!groups.has(key) && groups.size >= 8) break;
        const { data: appts } = await supabase
          .from('appointments')
          .select('time, status')
          .eq('doctor_id', slot.doctor_id)
          .eq('date', slot.date)
          .is('deleted_at', null);
        // Hoje: não oferece horário que já passou (nem o da próxima meia hora, sem tempo de chegar).
        const free = buildFreeSlots(slot, appts || [], slot.date === today ? nowMin + 30 : -1)
          .filter(t => { const m = toMin(t); return (minMin == null || m >= minMin) && (maxMin == null || m < maxMin); });
        if (free.length === 0) continue;
        if (!groups.has(key)) groups.set(key, { slot, free: [] });
        groups.get(key).free.push(...free);
      }

      const sample = (arr, n) => {
        if (arr.length <= n) return arr;
        const out = [];
        for (let k = 0; k < n; k++) out.push(arr[Math.round(k * (arr.length - 1) / (n - 1))]);
        return [...new Set(out)];
      };
      const results = [...groups.values()].slice(0, 6).map(({ slot, free }) => {
        const doctor = doctors.find(d => d.id === slot.doctor_id);
        const uniq = [...new Set(free)].sort();
        const manha = uniq.filter(t => toMin(t) < 12 * 60);
        const tarde = uniq.filter(t => toMin(t) >= 12 * 60);
        return {
          medico: doctor?.full_name?.trim(),
          especialidades: doctorSpecs(doctor).map(displaySpec),
          data: slot.date,
          dia_semana: weekday(slot.date),
          total_livres: uniq.length,
          manha: sample(manha, 4),
          tarde: sample(tarde, 4),
        };
      });
      if (results.length === 0) {
        const filtro = (minMin != null || maxMin != null) ? ' com esse filtro de horário' : '';
        return { erro: `Nenhum horário livre encontrado${filtro} nas agendas abertas a partir de ${startDate}. Diga isso ao paciente e ofereça outra data/período, outro médico da mesma especialidade, ou ligar para (31) 3222-1000 (a agenda pode ainda não ter sido aberta).` };
      }
      return { horarios: results, observacao: 'Os horários de "manha"/"tarde" são uma AMOSTRA dos livres; se o paciente pedir um horário específico que não aparece, chame de novo com apos_horario para conferir.' };
    }

    case 'buscar_consultas_paciente': {
      const { date: today } = nowBRT();
      const { data, error } = await supabase
        .from('appointments')
        .select('id, patient_name, doctor_name, date, time, status, specialty')
        .in('patient_phone', phoneVariants(patientPhone))
        .gte('date', today)
        // 'faltou' (migração 013): falta já registrada pela recepção — não é consulta a confirmar/remarcar.
        .not('status', 'in', '("cancelado","bloqueado","faltou")')
        .is('deleted_at', null)
        .order('date');
      if (error) throw error;
      if (!data || data.length === 0) return { encontradas: 0, obs: 'Nenhuma consulta futura com este telefone (nem com variações do número) — pode ter sido marcada com outro número. Peça o NOME COMPLETO do paciente (e a data ou o médico, se ele souber) e chame buscar_consulta_por_nome. Não mande ligar e não transfira por isso.' };
      const consultas = data.map(a => ({ ...a, time: hhmm(a.time), dia_semana: weekday(a.date), patient_name: a.patient_name?.replace(/\s+/g, ' ').trim() }));
      const nomes = [...new Set(consultas.map(a => normalizeName(a.patient_name)))];
      return nomes.length > 1
        ? { consultas, aviso: `Este telefone tem consultas de ${nomes.length} pacientes diferentes. Use só a(s) do paciente de quem a pessoa está falando (pergunte o nome se não souber) e não exponha as consultas dos outros.` }
        : { consultas };
    }

    case 'marcar_consulta': {
      const { paciente_nome, medico_nome, especialidade, data: dataConsulta, horario, convenio, observacao } = args;

      // Trava de segurança: nunca marcar com campo obrigatório vazio — já vimos o
      // modelo tentar marcar com medico_nome/convenio em branco (escolhia um médico
      // arbitrário e a marcação falhava silenciosamente). Bloqueia e pede pra confirmar.
      if (!medico_nome?.trim()) {
        return { erro: 'Faltou informar o médico. Pergunte ao paciente com qual médico ele quer marcar antes de tentar de novo — nunca marque sem saber o médico.' };
      }
      if (!convenio?.trim()) {
        return { erro: 'Faltou informar o convênio. Pergunte ao paciente se tem convênio ou prefere particular antes de tentar de novo.' };
      }
      if (!dataConsulta?.trim() || !horario?.trim()) {
        return { erro: 'Faltou informar a data ou o horário da consulta. Confirme com o paciente antes de tentar de novo.' };
      }

      // Trava de segurança: nunca marcar com só o primeiro nome (ex: nome do
      // contato do WhatsApp) — precisa ser nome completo, confirmado pelo paciente.
      const nomeParts = String(paciente_nome || '').trim().split(/\s+/).filter(Boolean);
      if (nomeParts.length < 2) {
        return { erro: 'Nome incompleto. Pergunte ao paciente o nome completo (nome e sobrenome) antes de marcar a consulta — não use apenas o primeiro nome.' };
      }

      // Trava de segurança: checa ambiguidade SÓ pelo nome, ignorando a especialidade
      // informada — porque a especialidade pode ter sido adivinhada pelo próprio
      // modelo pra tentar "desempatar" um nome homônimo (ex: "Bruna" bate com uma
      // ginecologista e uma nutricionista), o que marcaria o médico errado sem o
      // paciente ter confirmado nada. Nunca deixa a especialidade mascarar isso.
      const nameOnlyMatches = await findDoctors({ medico_nome });
      const uniqueNameOnlyNames = [...new Set(nameOnlyMatches.map(d => d.full_name.trim()))];
      if (uniqueNameOnlyNames.length > 1) {
        return {
          erro: `Esse nome bate com mais de um médico: ${uniqueNameOnlyNames.join(', ')}. Pergunte ao paciente qual deles é (nome completo) antes de marcar — não escolha pela especialidade informada, pergunte diretamente.`,
          opcoes: uniqueNameOnlyNames,
        };
      }

      const doctors = await findDoctors({ medico_nome, especialidade });
      if (doctors.length === 0) return { erro: 'Médico não encontrado.' };

      const doctor = doctors[0];
      const specs = doctorSpecs(doctor);
      const matched = matchingSpecs(doctor, especialidade);

      // Trava de segurança: este médico atende mais de uma especialidade (com valores
      // diferentes) e a especialidade não foi informada com clareza — NUNCA adivinha
      // qual, pergunte antes de marcar.
      if (matched.length === 0 && specs.length > 1) {
        return { erro: `Este médico atende mais de uma especialidade (${specs.join(', ')}), cada uma com valor diferente. Pergunte ao paciente qual especialidade ele precisa antes de marcar.` };
      }
      const spec = matched[0] || specs[0];
      if (isExamSpecialty(spec)) {
        return { erro: 'Isso é EXAME, o agente não agenda exames. Oriente o paciente a ligar para (31) 3222-1000.' };
      }
      let insuranceName = null;
      if (!/^(PARTICULAR|SEM CONVENIO|NENHUM|NAO TENHO)$/.test(normalizeName(convenio))) {
        const ins = await resolveInsurance(convenio);
        if (!ins.match) {
          return ins.options?.length
            ? { aviso: `"${convenio}" bate com mais de um convênio cadastrado. Pergunte ao paciente qual é antes de marcar.`, opcoes: ins.options }
            : { erro: `O convênio "${convenio}" não está cadastrado na clínica. Diga isso ao paciente e ofereça marcar como PARTICULAR, com observacao "Paciente informou convênio ${convenio} (não cadastrado) — recepção conferir na chegada"; a recepção confere desconto/cobertura no dia. Não transfira para atendente por isso.` };
        }
        insuranceName = ins.match.name;
      }
      const timeDB = horario.length === 5 ? horario + ':00' : horario;

      // Revalida conflito (o trigger do banco também protege, isso só dá uma mensagem melhor)
      const { data: conflict } = await supabase
        .from('appointments')
        .select('id, patient_phone, patient_name, doctor_name, date, time')
        .eq('doctor_id', doctor.id)
        .eq('date', dataConsulta)
        .eq('time', timeDB)
        .not('status', 'in', '("cancelado","bloqueado")')
        .is('deleted_at', null)
        .maybeSingle();
      if (conflict) {
        // Se o "conflito" é uma consulta que o PRÓPRIO paciente desta conversa já tem
        // nesse médico/data/hora, não é uma corrida com outra pessoa — é o paciente
        // confirmando de novo algo que o agente já marcou com sucesso há pouco (ex:
        // mensagem de confirmação chegou depois do agendamento já ter sido feito).
        // Nunca diga "foi ocupado" nesse caso, isso confundiria o paciente.
        if (samePhone(conflict.patient_phone, patientPhone)) {
          return {
            sucesso: true,
            ja_estava_marcada: true,
            consulta: { id: conflict.id, doctor_name: conflict.doctor_name, date: conflict.date, time: conflict.time },
          };
        }
        return { erro: 'Esse horário acabou de ser ocupado por outro paciente. Chame consultar_horarios_disponiveis imediatamente e já ofereça horários alternativos ao paciente.' };
      }

      const { data: created, error } = await supabase
        .from('appointments')
        .insert({
          patient_name: paciente_nome.trim(),
          patient_phone: canonicalLocal(patientPhone),
          patient_insurance: insuranceName,
          doctor_id: doctor.id,
          doctor_name: doctor.full_name,
          date: dataConsulta,
          time: timeDB,
          status: 'agendado',
          specialty: spec,
          source: 'whatsapp_ia',
          ...(observacao?.trim() ? { observations: `[Agente IA] ${observacao.trim().slice(0, 500)}` } : {}),
          created_by: 'Agente IA',
          created_by_name: 'Agente IA (WhatsApp)',
        })
        .select('id, doctor_name, date, time')
        .single();
      if (error) return { erro: `Não foi possível marcar: ${error.message}` };
      return { sucesso: true, consulta: created };
    }

    case 'remarcar_consulta': {
      const { appointment_id, nova_data, novo_horario, paciente_nome } = args;
      if (!appointment_id?.trim() || !nova_data?.trim() || !novo_horario?.trim()) {
        return { erro: 'Faltou informação para remarcar (consulta, data ou horário). Use buscar_consultas_paciente para achar o ID certo e confirme a nova data/horário com o paciente antes de tentar de novo.' };
      }
      const original = await consultaDoPaciente(appointment_id, patientPhone, paciente_nome, '*');
      if (!original) return { erro: ERRO_NAO_ACHOU };
      if (original.status === STATUS_FALTOU) return { erro: ERRO_FALTOU };

      const timeDB = novo_horario.length === 5 ? novo_horario + ':00' : novo_horario;
      const { data: conflict } = await supabase
        .from('appointments')
        .select('id, patient_phone, doctor_name, date, time')
        .eq('doctor_id', original.doctor_id)
        .eq('date', nova_data)
        .eq('time', timeDB)
        .not('status', 'in', '("cancelado","bloqueado")')
        .is('deleted_at', null)
        .maybeSingle();
      if (conflict) {
        // Mesmo caso de marcar_consulta: se o "conflito" é a remarcação que o próprio
        // paciente já fez há pouco (ex: confirmação chegou atrasada), não é corrida
        // com outra pessoa — não diga "foi ocupado".
        if (samePhone(conflict.patient_phone, patientPhone)) {
          return { sucesso: true, ja_estava_marcada: true, consulta: conflict };
        }
        return { erro: 'Esse horário acabou de ser ocupado por outro paciente. Chame consultar_horarios_disponiveis imediatamente e já ofereça horários alternativos ao paciente.' };
      }

      const { data: created, error: insertErr } = await supabase
        .from('appointments')
        .insert({
          patient_name: original.patient_name,
          patient_phone: original.patient_phone,
          patient_cpf: original.patient_cpf,
          patient_insurance: original.patient_insurance,
          doctor_id: original.doctor_id,
          doctor_name: original.doctor_name,
          specialty: original.specialty,
          date: nova_data,
          time: timeDB,
          status: 'agendado',
          source: 'whatsapp_ia',
          created_by: 'Agente IA',
          created_by_name: 'Agente IA (WhatsApp) — remarcação',
        })
        .select('id, doctor_name, date, time')
        .single();
      if (insertErr) return { erro: `Não foi possível remarcar: ${insertErr.message}` };

      await supabase
        .from('appointments')
        .update({ status: 'cancelado', updated_at: new Date().toISOString() })
        .eq('id', original.id);

      return { sucesso: true, consulta: created };
    }

    case 'cancelar_consulta': {
      const { appointment_id, paciente_nome } = args;
      if (!appointment_id?.trim()) {
        return { erro: 'Faltou identificar qual consulta cancelar. Use buscar_consultas_paciente primeiro.' };
      }
      const original = await consultaDoPaciente(appointment_id, patientPhone, paciente_nome, 'id, status');
      if (!original) return { erro: ERRO_NAO_ACHOU };
      if (original.status === STATUS_FALTOU) return { erro: ERRO_FALTOU };

      const { error } = await supabase
        .from('appointments')
        .update({ status: 'cancelado', updated_at: new Date().toISOString() })
        .eq('id', appointment_id);
      if (error) return { erro: `Não foi possível cancelar: ${error.message}` };
      return { sucesso: true };
    }

    case 'orcar_exames': {
      const lista = Array.isArray(args.exames) ? args.exames : [args.exames].filter(Boolean);
      if (!lista.length) return { erro: 'Informe quais exames o paciente quer orçar.' };
      const conv = String(args.convenio || '').trim();
      // Só laboratório: sempre tabela particular, não precisa perguntar convênio.
      if (soLaboratorio(lista)) {
        const orc = orcarExames(lista, { convenio: false });
        orc.pagamento = 'laboratório: sempre pela tabela particular (não precisa perguntar convênio ou particular)';
        if (!ehParticular(conv)) orc.laboratorio_convenio = `${AVISO_LAB_CONVENIO} Diga isso ao paciente.`;
        return orc;
      }
      const rc = await resolverConvenioExame(conv);
      if (rc.retorno) return rc.retorno;
      const { usaConvenio, convenioNome, aviso } = rc;
      const orc = orcarExames(lista, { convenio: usaConvenio });
      if (!conv) {
        orc.pagamento = 'não informado — Raio-X/complementares mostram valor_convenio e valor_particular; pergunte se é convênio ou particular (laboratório é sempre particular)';
        delete orc.total;
        delete orc.formas_pagamento;
        delete orc.desconto;
      } else if (usaConvenio) {
        orc.pagamento = `convênio ${convenioNome} (valor de convênio da tabela para Raio-X/complementares; levar carteirinha e guia autorizada, se o convênio exigir)`;
      }
      if (aviso) orc.aviso = aviso;
      if (!ehParticular(conv) && orc.itens.some(i => i.tipo === 'Laboratório')) orc.laboratorio_convenio = `${AVISO_LAB_CONVENIO} Diga isso ao paciente.`;
      return orc;
    }

    case 'enviar_orcamento_pdf':
      return enviarOrcamentoPdf(args, { patientPhone, patientName });

    case 'registrar_numero_errado': {
      const { observacao } = args;
      const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const { data: notifs } = await supabase
        .from('whatsapp_notifications')
        .select('id, appointment_id')
        .in('patient_phone', phoneVariants(patientPhone))
        .gte('sent_at', since);
      const apptIds = [...new Set((notifs || []).map(n => n.appointment_id).filter(Boolean))];
      if (notifs?.length) {
        await supabase.from('whatsapp_notifications').update({ status: 'numero_errado', patient_response: observacao || null })
          .in('id', notifs.map(n => n.id));
      }
      for (const id of apptIds) {
        const { data: a } = await supabase.from('appointments').select('notes').eq('id', id).maybeSingle();
        const note = `[WhatsApp ${new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })}] Telefone informado não é do paciente${observacao ? ` (${observacao})` : ''}. Atualizar cadastro.`;
        await supabase.from('appointments').update({ notes: a?.notes ? `${a.notes}\n${note}` : note }).eq('id', id);
      }
      return { sucesso: true, consultas_marcadas_para_revisao: apptIds.length };
    }

    case 'alterar_convenio_consulta': {
      const { appointment_id, convenio, paciente_nome } = args;
      if (!appointment_id?.trim() || !convenio?.trim()) return { erro: 'Faltou a consulta ou o convênio. Use buscar_consultas_paciente e confirme o convênio com o paciente.' };
      const appt = await consultaDoPaciente(appointment_id, patientPhone, paciente_nome, 'id, doctor_name, date, time, status, patient_insurance');
      if (!appt) return { erro: ERRO_NAO_ACHOU };
      if (['cancelado', 'bloqueado', STATUS_FALTOU, 'atendido'].includes(appt.status)) return { erro: `Essa consulta está com status "${appt.status}" e não pode ter o convênio trocado por aqui.` };
      let novo = null;
      if (!/^(PARTICULAR|SEM CONVENIO|NENHUM|NAO TENHO)$/.test(normalizeName(convenio))) {
        const ins = await resolveInsurance(convenio);
        if (!ins.match) {
          return ins.options?.length
            ? { aviso: `"${convenio}" bate com mais de um convênio cadastrado. Pergunte qual é.`, opcoes: ins.options }
            : { erro: `O convênio "${convenio}" não está cadastrado. Mantenha como está ou particular, e avise que a recepção confere desconto/cobertura na chegada.` };
        }
        novo = ins.match.name;
      }
      const { error } = await supabase.from('appointments')
        .update({ patient_insurance: novo, updated_at: new Date().toISOString() })
        .eq('id', appt.id);
      if (error) return { erro: `Não foi possível alterar: ${error.message}` };
      return { sucesso: true, consulta: { id: appt.id, doctor_name: appt.doctor_name, date: appt.date, time: appt.time }, convenio_anterior: appt.patient_insurance || 'Particular', convenio_novo: novo || 'Particular' };
    }

    case 'buscar_consulta_por_nome': {
      const nome = normalizeName(args.nome_completo || '');
      if (nome.split(' ').filter(Boolean).length < 2) return { erro: 'Peça o nome completo do paciente (nome e sobrenome).' };
      const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
      let q = supabase.from('appointments')
        .select('id, patient_name, doctor_name, specialty, date, time, status, patient_insurance')
        .gte('date', args.data || hoje)
        .not('status', 'in', '("cancelado","bloqueado","faltou")')
        .is('deleted_at', null)
        .ilike('patient_name', `%${(args.nome_completo || '').trim().split(/\s+/)[0]}%`)
        .order('date').limit(200);
      if (args.data) q = q.lte('date', args.data);
      const { data, error } = await q;
      if (error) throw error;
      let achadas = (data || []).filter(a => normalizeName(a.patient_name || '') === nome);
      if (args.medico) {
        const m = normalizeName(args.medico).replace(/\b(DR|DRA)\b\.?/g, '').trim();
        const porMedico = achadas.filter(a => normalizeName(a.doctor_name || '').includes(m.split(' ')[0] || ''));
        if (porMedico.length) achadas = porMedico;
      }
      if (!achadas.length) return { encontradas: 0, obs: 'Nenhuma consulta futura com esse nome exato. Confirme a grafia do nome; se não achar, ofereça marcar uma nova consulta.' };
      return {
        encontradas: achadas.length,
        consultas: achadas.slice(0, 5).map(({ patient_name, ...a }) => a), // eslint-disable-line no-unused-vars
        obs: 'Para remarcar/cancelar/confirmar/alterar convênio destas consultas, passe paciente_nome com o nome completo exato que o paciente informou.',
      };
    }

    case 'confirmar_consulta': {
      const { appointment_id, paciente_nome } = args;
      if (!appointment_id?.trim()) {
        return { erro: 'Faltou identificar qual consulta confirmar. Use buscar_consultas_paciente primeiro.' };
      }
      const appt = await consultaDoPaciente(appointment_id, patientPhone, paciente_nome, 'id, doctor_name, date, time, status');
      if (!appt) return { erro: ERRO_NAO_ACHOU };
      if (appt.status === 'cancelado') return { erro: 'Essa consulta está cancelada, não dá para confirmar.' };
      if (appt.status === STATUS_FALTOU) return { erro: ERRO_FALTOU };
      if (appt.status !== 'confirmado') {
        const { error } = await supabase
          .from('appointments')
          .update({
            status: 'confirmado',
            confirmed_by_name: 'WhatsApp IA',
            confirmed_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq('id', appt.id);
        if (error) return { erro: `Não foi possível confirmar: ${error.message}` };
      }
      await supabase
        .from('whatsapp_notifications')
        .update({ status: 'confirmado' })
        .eq('appointment_id', appt.id)
        .in('status', ['enviado', 'aguardando_reagendamento']);
      return { sucesso: true, consulta: { doctor_name: appt.doctor_name, date: appt.date, time: appt.time } };
    }

    default:
      return { erro: `Ferramenta desconhecida: ${name}` };
  }
}
