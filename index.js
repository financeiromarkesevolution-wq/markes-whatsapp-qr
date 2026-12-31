import express from 'express';
import pino from 'pino';
import QRCode from 'qrcode';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  Browsers,
  jidNormalizedUser,
} from '@whiskeysockets/baileys';

/**
 * Ponte WhatsApp por QR (nao oficial) para o CRM Markes Evolution.
 * Feita para durar: aquecimento gradual, limite por hora e por dia,
 * janela de horario comercial, presenca "digitando", intervalo aleatorio,
 * bloqueio de mensagens com muitos links e desligamento em sinal de risco.
 *
 * Contrato usado pelo CRM:
 *   GET  /status   -> { connected, number, name, status, enviadosHoje, limiteHoje, ... }
 *   GET  /qr       -> { connected, qr, status }
 *   POST /send     -> { to, text }
 *   POST /logout   -> encerra a sessao
 *   POST /webhook  -> { url, token } destino das mensagens recebidas
 * Todas, menos /health, exigem x-api-key = API_KEY.
 */

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || '';
const ADMIN_KEY = process.env.ADMIN_KEY || ''; // chave extra de administracao (uso interno do assistente)
const AUTH_DIR = process.env.AUTH_DIR || path.resolve('auth');
const DATA_DIR = process.env.DATA_DIR || path.dirname(AUTH_DIR);
const CRM_WEBHOOK_URL = process.env.CRM_WEBHOOK_URL || 'https://markes-evolution-crm-copy-04ca84c0.base44.app/functions/whatsappQrEntrada';
// O CRM usa o mesmo token que manda para ca; por isso o padrao e o proprio API_KEY.
// o CRM usa a mesma chave nos dois sentidos (x-api-key do guard e token do webhook)
const CRM_WEBHOOK_TOKEN = API_KEY;

// Travas de seguranca (padroes conservadores)
const MAX_PER_DAY = Number(process.env.MAX_PER_DAY || 40);
const MAX_PER_HOUR = Number(process.env.MAX_PER_HOUR || 8);
// Respostas escritas pelo time no CRM nao entram no aquecimento de prospeccao.
const MAX_MANUAL_PER_HOUR = Number(process.env.MAX_MANUAL_PER_HOUR || 120);
const DELAY_MIN_MS = Number(process.env.DELAY_MIN_MS || 45000);
const DELAY_MAX_MS = Number(process.env.DELAY_MAX_MS || 120000);
const BUSINESS_HOURS_ONLY = (process.env.BUSINESS_HOURS_ONLY || 'true') !== 'false';
const SEND_WINDOW = process.env.SEND_WINDOW || '8-20'; // hora inicio-fim, America/Sao_Paulo
const WARMUP = (process.env.WARMUP || 'true') !== 'false';
const MAX_LINKS = Number(process.env.MAX_LINKS || 1);
const TYPING_SIMULATION = (process.env.TYPING_SIMULATION || 'true') !== 'false';

const logger = pino({ level: process.env.LOG_LEVEL || 'silent' });
const COUNTER_FILE = path.join(DATA_DIR, 'contadores.json');
const LOG_FILE = path.join(DATA_DIR, 'envios.log');

const state = {
  pairPhone: null,
  pairCode: null,
  sock: null,
  connected: false,
  me: null,
  qrDataUrl: null,
  qrRaw: null,
  lastStatus: 'iniciando',
  paused: false,
  pauseReason: null,
  queue: [],
  sending: false,
  hook: { url: CRM_WEBHOOK_URL, token: CRM_WEBHOOK_TOKEN },
  counters: { dia: todayKey(), enviadosDia: 0, hora: hourKey(), enviadosHora: 0, enviadosHoraManual: 0, enviadosHoraProspeccao: 0, primeiraConexao: null },
};

function todayKey() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}
function hourKey() {
  const h = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }).format(new Date());
  return `${todayKey()}T${h}`;
}
function loadCounters() {
  try {
    const raw = JSON.parse(fs.readFileSync(COUNTER_FILE, 'utf8'));
    state.counters = { ...state.counters, ...raw };
  } catch {}
}
function saveCounters() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(COUNTER_FILE, JSON.stringify(state.counters, null, 2));
  } catch {}
}
function rollCounters() {
  const d = todayKey();
  const h = hourKey();
  if (state.counters.dia !== d) {
    state.counters.dia = d;
    state.counters.enviadosDia = 0;
  }
  if (state.counters.hora !== h) {
    state.counters.hora = h;
    state.counters.enviadosHora = 0;
    state.counters.enviadosHoraManual = 0;
    state.counters.enviadosHoraProspeccao = 0;
  }
}
function daysSinceFirstConnection() {
  if (!state.counters.primeiraConexao) return 0;
  const start = new Date(state.counters.primeiraConexao + 'T00:00:00-03:00');
  return Math.floor((Date.now() - start.getTime()) / 86400000);
}
function dailyLimit() {
  if (!WARMUP) return MAX_PER_DAY;
  const d = daysSinceFirstConnection();
  const ramp = d <= 2 ? 20 : d <= 5 ? 30 : d <= 10 ? 40 : MAX_PER_DAY;
  return Math.min(ramp, MAX_PER_DAY);
}
function insideSendWindow() {
  if (!BUSINESS_HOURS_ONLY) return true;
  const [ini, fim] = SEND_WINDOW.split('-').map((n) => Number(n));
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }).format(new Date())
  );
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', weekday: 'short' }).format(new Date());
  if (weekday === 'Sun') return false;
  return hour >= ini && hour < fim;
}
function countLinks(text) {
  return (String(text).match(/https?:\/\//gi) || []).length;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function toJid(to) {
  const digits = String(to || '').replace(/\D/g, '');
  if (!digits) return null;
  return `${digits}@s.whatsapp.net`;
}
function logSend(entry) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch {}
}
function extractText(message) {
  if (!message) return '';
  const m = message.message || {};
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    ''
  );
}

async function notifyCrm(payload) {
  if (!state.hook.url) {
    console.error('webhook do CRM nao configurado');
    return { ok: false, motivo: 'sem_webhook' };
  }
  try {
    const res = await fetch(state.hook.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': state.hook.token || '' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });
    const body = await res.text();
    if (!res.ok) console.error('CRM recusou:', res.status, body.slice(0, 300));
    else console.log('CRM aceitou mensagem de', payload.from, '-', res.status, body.slice(0, 200));
    return { ok: res.ok, status: res.status, body: body.slice(0, 500) };
  } catch (err) {
    console.error('falha ao avisar o CRM:', err.message);
    return { ok: false, motivo: err.message };
  }
}

async function startSocket() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    auth: authState,
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    getMessage: async () => ({ conversation: '' }),
  });

  state.sock = sock;
  state.lastStatus = 'aguardando leitura';

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      state.qrRaw = qr;
      try {
        state.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
      } catch {
        state.qrDataUrl = null;
      }
      state.lastStatus = 'aguardando leitura';
      state.connected = false;
    }

    if (connection === 'open') {
      state.connected = true;
      state.qrDataUrl = null;
      state.qrRaw = null;
      state.lastStatus = 'conectado';
      const id = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
      state.me = { id, number: id ? id.split('@')[0] : null, name: sock.user?.name || sock.user?.verifiedName || null };
      if (!state.counters.primeiraConexao) {
        state.counters.primeiraConexao = todayKey();
        saveCounters();
      }
      console.log('conectado como', state.me.number);
    }

    if (connection === 'close') {
      state.connected = false;
      state.me = null;
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      if (loggedOut) {
        try {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        } catch {}
        state.qrDataUrl = null;
        state.lastStatus = 'desconectado';
      } else {
        state.lastStatus = 'reconectando';
        setTimeout(() => startSocket().catch((e) => console.error('reconexao falhou:', e.message)), 8000);
      }
    }
  });

  if (state.pairPhone) {
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(state.pairPhone);
        state.pairCode = code;
        console.log('codigo de pareamento:', code);
      } catch (e) {
        console.error('falha no pareamento:', e?.message || e);
      }
    }, 3000);
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        if (!msg.message || msg.key.fromMe) continue;
        const jid = msg.key.remoteJid || '';
        if (jid.endsWith('@g.us')) continue;
        const text = extractText(msg);
        const audioMsg = msg.message?.audioMessage;
        // texto ou audio: o resto (imagem sem legenda, figurinha, video) e ignorado
        if (!text && !audioMsg) continue;
        // numero real: em conversas novas o WhatsApp entrega um LID (@lid) no remoteJid
        const pnJid = msg.key.remoteJidAlt || msg.key.senderPn || msg.key.participantPn || '';
        const realJid = pnJid && /@s\.whatsapp\.net$/.test(pnJid) ? pnJid : jid;
        const numero = realJid.split('@')[0];
        const payload = {
          from: numero,
          pushName: msg.pushName || '',
          text,
          timestamp: Number(msg.messageTimestamp || Date.now() / 1000),
          messageId: msg.key.id,
        };
        if (!text && audioMsg) {
          // audio: baixa a midia e manda em base64; o CRM sobe no storage e transcreve
          try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
              logger,
              reuploadRequest: state.sock.updateMediaMessage,
            });
            if (buffer && buffer.length) {
              payload.audio = { base64: buffer.toString('base64'), mimetype: audioMsg.mimetype || 'audio/ogg' };
              console.log('audio encaminhado ao CRM:', numero, Math.round(buffer.length / 1024) + 'KB');
            } else {
              payload.text = '[audio recebido, arquivo vazio]';
            }
          } catch (e) {
            console.error('falha ao baixar audio:', e.message);
            payload.text = '[audio recebido, falha no download]';
          }
        }
        await notifyCrm(payload);
      } catch (err) {
        console.error('erro processando mensagem:', err.message);
      }
    }
  });

  return sock;
}

function guard(job) {
  rollCounters();
  if (state.paused) return 'envio pausado por seguranca: ' + (state.pauseReason || 'sinal de risco');
  if (!state.connected || !state.sock) return 'whatsapp desconectado';
  if (job.manual) {
    // Resposta escrita pelo time: sem janela e sem limite de aquecimento, so um teto anti-flood.
    if ((state.counters.enviadosHoraManual || 0) >= MAX_MANUAL_PER_HOUR) return `limite por hora de respostas atingido (${MAX_MANUAL_PER_HOUR})`;
  } else {
    if (!insideSendWindow()) return `fora da janela de envio (${SEND_WINDOW}h, sem domingo)`;
    if (state.counters.enviadosDia >= dailyLimit()) return `limite diario de aquecimento atingido (${dailyLimit()})`;
    if ((state.counters.enviadosHoraProspeccao || 0) >= MAX_PER_HOUR) return `limite por hora atingido (${MAX_PER_HOUR})`;
  }
  if (countLinks(job.text) > MAX_LINKS) return `mensagem com links demais (${countLinks(job.text)}); maximo ${MAX_LINKS}`;
  if (String(job.text).length > 1200) return 'mensagem longa demais para prospeccao';
  return null;
}

async function processQueue() {
  if (state.sending) return;
  state.sending = true;
  try {
    while (state.queue.length) {
      const job = state.queue.shift();
      const blocked = guard(job);
      if (blocked) {
        logSend({ to: job.to, status: 'bloqueado', motivo: blocked });
        job.resolve({ ok: false, error: blocked });
        continue;
      }
      const jid = toJid(job.to);
      if (!jid) {
        job.resolve({ ok: false, error: 'numero invalido' });
        continue;
      }
      try {
        let candidates = [jid];
        try {
          const info = await state.sock.onWhatsApp(jid);
          const hit = info && info[0];
          if (hit && hit.jid && !candidates.includes(hit.jid)) candidates.unshift(hit.jid);
          if (hit && hit.lid && !candidates.includes(hit.lid)) candidates.push(hit.lid);
        } catch {}
        if (TYPING_SIMULATION) {
          try {
            await state.sock.sendPresenceUpdate('composing', jid);
            const typing = job.manual
              ? Math.min(2500, 600 + Math.floor(String(job.text).length * 15))
              : Math.min(15000, 1500 + Math.floor(String(job.text).length * 40));
            await sleep(typing);
            await state.sock.sendPresenceUpdate('paused', jid);
          } catch {}
        }
        let sent = null;
        let ultimoErro = null;
        for (const cand of candidates) {
          try {
            sent = await state.sock.sendMessage(cand, { text: job.text });
            jid = cand;
            break;
          } catch (e) {
            ultimoErro = e;
            const m = e?.message || '';
            if (!/bad-request/i.test(m)) break;
          }
        }
        if (!sent) throw ultimoErro || new Error('falha no envio');
        state.counters.enviadosDia += 1;
        state.counters.enviadosHora += 1;
        if (job.manual) state.counters.enviadosHoraManual = (state.counters.enviadosHoraManual || 0) + 1;
        else state.counters.enviadosHoraProspeccao = (state.counters.enviadosHoraProspeccao || 0) + 1;
        saveCounters();
        logSend({ to: jid.split('@')[0], status: 'enviado', id: sent?.key?.id || null });
        job.resolve({ ok: true, id: sent?.key?.id || null, to: jid.split('@')[0] });
      } catch (err) {
        const msg = err?.message || 'erro no envio';
        console.error('[send] falhou para', jid, '|', msg, '|', JSON.stringify(err?.data || err?.output || {}).slice(0, 500));
        if (/forbidden|not authorized|401|403/i.test(msg)) {
          state.paused = true;
          state.pauseReason = 'o WhatsApp recusou o envio, possivel sinal de bloqueio';
        }
        logSend({ to: job.to, status: 'erro', motivo: msg });
        job.resolve({ ok: false, error: msg });
      }
      const wait = DELAY_MIN_MS + Math.floor(Math.random() * Math.max(1, DELAY_MAX_MS - DELAY_MIN_MS));
      await sleep(wait);
    }
  } finally {
    state.sending = false;
  }
}

function enqueueSend(to, text, manual) {
  return new Promise((resolve) => {
    state.queue.push({ to, text, manual: manual === true, resolve });
    processQueue();
  });
}

const app = express();
app.use(express.json({ limit: '2mb' }));

app.get('/health', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));

app.use((req, res, next) => {
  if (!API_KEY) return res.status(500).json({ ok: false, error: 'API_KEY nao configurada no servico' });
  const enviada = req.get('x-api-key') || '';
  const aceita = enviada === API_KEY || (ADMIN_KEY && enviada === ADMIN_KEY);
  if (!aceita) return res.status(401).json({ ok: false, error: 'unauthorized' });
  next();
});

app.get('/status', (_req, res) => {
  rollCounters();
  res.json({
    ok: true,
    connected: state.connected,
    number: state.me?.number || null,
    name: state.me?.name || null,
    status: state.lastStatus,
    pausado: state.paused,
    motivoPausa: state.pauseReason,
    enviadosHoje: state.counters.enviadosDia,
    limiteHoje: dailyLimit(),
    enviadosHora: state.counters.enviadosHora,
    limiteHora: MAX_PER_HOUR,
    janelaEnvio: `${SEND_WINDOW}h (sem domingo)`,
    aquecimentoDia: daysSinceFirstConnection() + 1,
    fila: state.queue.length,
  });
});

app.get('/qr', async (_req, res) => {
  if (state.connected) {
    return res.json({ ok: true, connected: true, qr: null, status: 'conectado', number: state.me?.number || null });
  }
  if (!state.qrDataUrl && state.qrRaw) {
    try {
      state.qrDataUrl = await QRCode.toDataURL(state.qrRaw, { margin: 1, width: 320 });
    } catch {}
  }
  res.json({ ok: true, connected: false, qr: state.qrDataUrl, status: state.lastStatus });
});

app.post('/send', async (req, res) => {
  const { to, text, manual } = req.body || {};
  if (!to || !text) return res.status(400).json({ ok: false, error: 'informe to e text' });
  const result = await enqueueSend(to, text, manual);
  res.status(result.ok ? 200 : 422).json(result);
});

app.post('/pair', async (req, res) => {
  const phone = String((req.body || {}).phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).json({ ok: false, error: 'informe phone' });
  state.pairPhone = phone;
  state.pairCode = null;
  try {
    if (state.sock && !state.connected) {
      const code = await state.sock.requestPairingCode(phone);
      state.pairCode = code;
    } else if (!state.sock) {
      startSocket().catch(() => {});
    }
  } catch (e) {
    return res.json({ ok: false, error: e?.message || String(e) });
  }
  for (let i = 0; i < 40; i++) {
    if (state.pairCode) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  res.json({ ok: !!state.pairCode, phone, code: state.pairCode });
});

app.post('/debug-enviar', async (req, res) => {
  const { to } = req.body || {};
  const digits = String(to || '').replace(/\D/g, '');
  if (!digits) return res.status(400).json({ ok: false, error: 'informe to' });
  const out = { ok: true, digits, connected: state.connected, sock: !!state.sock };
  try {
    const info = await state.sock.onWhatsApp(digits + '@s.whatsapp.net');
    out.onWhatsApp = info;
  } catch (e) {
    out.onWhatsAppErro = e?.message || String(e);
  }
  try {
    const hit = (out.onWhatsApp && out.onWhatsApp[0]) || {};
    const cands = [hit.jid, digits + '@s.whatsapp.net', hit.lid].filter(Boolean);
    out.tentativas = [];
    let sent = null;
    for (const jid of cands) {
      try {
        sent = await state.sock.sendMessage(jid, { text: 'diagnostico ' + new Date().toISOString() });
        out.jidUsado = jid;
        out.tentativas.push(jid + ':ok');
        break;
      } catch (e2) {
        out.tentativas.push(jid + ':' + (e2?.message || 'erro'));
      }
    }
    if (!sent) throw new Error('todas as tentativas falharam');
    out.enviado = true;
    out.id = sent?.key?.id || null;
  } catch (e) {
    out.enviado = false;
    out.erro = e?.message || String(e);
    out.erroDados = JSON.stringify(e?.data || e?.output || {}).slice(0, 800);
  }
  res.json(out);
});

app.post('/resume', (req, res) => {
  const { confirmar } = req.body || {};
  if (confirmar !== true) return res.status(400).json({ ok: false, error: 'envie confirmar: true' });
  state.paused = false;
  state.pauseReason = null;
  res.json({ ok: true, status: 'envio liberado' });
});

app.post('/logout', async (_req, res) => {
  try {
    if (state.sock) await state.sock.logout();
  } catch {}
  state.connected = false;
  state.me = null;
  state.qrDataUrl = null;
  state.lastStatus = 'desconectado';
  res.json({ ok: true, status: 'desconectado' });
});

const HOOK_FILE = path.join(DATA_DIR, 'hook.json');

function loadHook() {
  try {
    const raw = JSON.parse(fs.readFileSync(HOOK_FILE, 'utf8'));
    if (raw?.url) state.hook = { url: raw.url, token: raw.token || '' };
  } catch {}
}

function saveHook() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(HOOK_FILE, JSON.stringify(state.hook, null, 2));
  } catch {}
}

app.post('/webhook', (req, res) => {
  const { url, token } = req.body || {};
  state.hook = { url: url || '', token: token || '' };
  saveHook();
  res.json({ ok: true, hook: state.hook.url ? 'configurado' : 'vazio' });
});

// Teste do caminho servico -> CRM (nao envia nada no WhatsApp).
app.post('/teste-crm', async (req, res) => {
  const r = await notifyCrm({
    from: '5500000000000',
    pushName: 'Teste Apollo',
    text: 'Mensagem de teste tecnico do encaminhamento para o CRM.',
    timestamp: Math.floor(Date.now() / 1000),
    messageId: 'TESTE-' + Date.now(),
  });
  res.json({ ...r, url: state.hook.url, token_usado: state.hook.token ? 'definido' : 'vazio' });
});

loadCounters();
loadHook();
app.listen(PORT, () => {
  console.log(`servico no ar na porta ${PORT}`);
  startSocket().catch((e) => console.error('falha ao iniciar socket:', e.message));
});
