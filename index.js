const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const axios = require('axios');
const pino = require('pino');
const http = require('http');
const NodeCache = require('node-cache');

const BOT_NAME = 'طارق';
const msgRetryCounterCache = new NodeCache();
const PHONE_NUMBER = process.env.PHONE_NUMBER;
const GEMINI_KEY = process.env.GEMINI_API_KEY;

// ===== سيرفر HTTP عشان Render =====
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200);
  res.end(`${BOT_NAME} شغال ✅`);
}).listen(PORT, () => console.log(`🌐 ${BOT_NAME} على بورت ${PORT}`));

// ===== تحقق من المفتاح عند البدء =====
async function checkGeminiKey() {
  if (!GEMINI_KEY) {
    console.error('❌ GEMINI_API_KEY مش موجود في Environment Variables!');
    return false;
  }
  try {
    await axios.post(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${GEMINI_KEY}`,
      { contents: [{ parts: [{ text: 'مرحبا' }] }] },
      { headers: { 'Content-Type': 'application/json' }, timeout: 10000 }
    );
    console.log('✅ مفتاح Gemini شغال!');
    return true;
  } catch (e) {
    const status = e.response?.status;
    if (status === 400) console.error('❌ مفتاح Gemini غلط أو منتهي!');
    else if (status === 429) console.error('❌ تجاوزت حد الطلبات على Gemini!');
    else if (status === 403) console.error('❌ مفتاح Gemini محجوب أو غير مفعل!');
    else console.error('❌ خطأ Gemini:', e.message);
    return false;
  }
}

// ===== ذاكرة المحادثات =====
const memory = new Map();
function getMemory(userId) {
  if (!memory.has(userId)) memory.set(userId, []);
  return memory.get(userId);
}

// ===== الكلمات السيئة =====
const BAD_WORDS = [
  'كلب','حمار','غبي','احمق','معرص','ابن الحرام',
  'يلعن','عرص','شرموط','قحبة','زبالة','خنزير',
  'تبان','منيوك','زاني','فاسق','لقيط','عاهرة','ديوث'
];
const hasBadWord = (text) => BAD_WORDS.some(w => text.toLowerCase().includes(w));

// ===== Gemini مع معالجة أخطاء كاملة =====
async function askGemini(userId, userMessage) {
  if (!GEMINI_KEY) return '⚠️ مفتاح Gemini مش موجود، حطه في Environment Variables';

  const hist = getMemory(userId);
  const contents = [
    ...hist.slice(-6),
    { role: 'user', parts: [{ text: userMessage }] }
  ];

  let attempt = 0;
  const maxAttempts = 2;

  while (attempt < maxAttempts) {
    try {
      const res = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${GEMINI_KEY}`,
        {
          system_instruction: {
            parts: [{
              text: `اسمك ${BOT_NAME}. أنت مساعد شخصي لصاحبك.
- ردودك مختصرة جداً (جملة أو جملتين بحد أقصى)
- بالعربية دائماً
- ودود ومحترم
- تتذكر سياق المحادثة`
            }]
          },
          contents,
          generationConfig: { maxOutputTokens: 200, temperature: 0.7 }
        },
        { headers: { 'Content-Type': 'application/json' }, timeout: 20000 }
      );

      const reply = res.data.candidates[0].content.parts[0].text.trim();

      // حفظ المحادثة
      hist.push({ role: 'user', parts: [{ text: userMessage }] });
      hist.push({ role: 'model', parts: [{ text: reply }] });
      if (hist.length > 20) hist.splice(0, 2);

      return reply;

    } catch (e) {
      attempt++;
      const status = e.response?.status;
      console.error(`❌ خطأ Gemini (محاولة ${attempt}):`, e.message);

      if (status === 429) return '⚠️ تجاوزت حد الطلبات، جرب بعد دقيقة';
      if (status === 400) return '⚠️ مفتاح Gemini غلط، تحقق منه في Render';
      if (status === 403) return '⚠️ مفتاح Gemini محجوب أو منتهي الصلاحية';
      if (e.code === 'ECONNABORTED') {
        if (attempt < maxAttempts) {
          console.log('⏳ timeout، أعيد المحاولة...');
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        return '⚠️ الاتصال بطيء، جرب مرة ثانية';
      }

      if (attempt >= maxAttempts) return '⚠️ ما قدرت أتصل بـ Gemini، جرب بعد شوي';
    }
  }
}

// ===================================================
//              🚀 تشغيل البوت
// ===================================================
async function startBot() {
  // تحقق من المفتاح أول شي
  await checkGeminiKey();

  const { state, saveCreds } = await useMultiFileAuthState('auth_info');
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
    },
    printQRInTerminal: false,
    logger: pino({ level: 'silent' }),
    msgRetryCounterCache,
    generateHighQualityLinkPreview: false,
    syncFullHistory: false,
    markOnlineOnConnect: true,
  });

  // رقم المالك
  const cleanNumber = PHONE_NUMBER?.replace(/[^0-9]/g, '');
  const ownerJid = `${cleanNumber}@s.whatsapp.net`;

  if (!sock.authState.creds.registered) {
    if (!PHONE_NUMBER) {
      console.log('❌ حط PHONE_NUMBER في Environment Variables');
      process.exit(1);
    }
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(cleanNumber);
        console.log(`\n✅ كود الربط: ${code}`);
        console.log('واتساب ← الأجهزة المرتبطة ← ربط جهاز ← ربط برقم الهاتف\n');
      } catch (err) {
        console.error('خطأ كود:', err.message);
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'close') {
      const shouldReconnect = (lastDisconnect?.error instanceof Boom)
        ? lastDisconnect.error.output?.statusCode !== DisconnectReason.loggedOut
        : true;
      console.log('❌ انقطع، جاري إعادة الاتصال...');
      if (shouldReconnect) startBot();
    } else if (connection === 'open') {
      console.log(`✅ ${BOT_NAME} متصل! المالك: ${ownerJid}`);
    }
  });

  // ===== ترحيب بالأعضاء الجدد =====
  sock.ev.on('group-participants.update', async ({ id, participants, action }) => {
    if (action === 'add') {
      for (const participant of participants) {
        try {
          await sock.sendMessage(id, {
            text: `👋 أهلاً @${participant.split('@')[0]}! نورت المجموعة 🌟`,
            mentions: [participant]
          });
        } catch (e) { console.error('خطأ ترحيب:', e.message); }
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;
      if (!msg.message) continue;

      const sender = msg.key.remoteJid;
      const isGroup = sender.endsWith('@g.us');
      const senderUser = msg.key.participant || msg.key.remoteJid;

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text || '';

      if (!text.trim()) continue;
      const body = text.trim();

      const isOwner = senderUser === ownerJid || sender === ownerJid;

      // ===== فلتر الكلام السيء =====
      if (isGroup && hasBadWord(body)) {
        try {
          await sock.sendMessage(sender, { delete: msg.key });
          await sock.sendMessage(sender, {
            text: `⚠️ تحذير @${senderUser.split('@')[0]} - الكلام السيء ممنوع!`,
            mentions: [senderUser]
          });
        } catch (e) { console.error('خطأ حذف:', e.message); }
        continue;
      }

      // ===== تجاهل غير المالك =====
      if (!isOwner) continue;

      console.log(`📩 المالك: ${body}`);

      // ===== أوامر المجموعة =====
      if (isGroup && body.startsWith('!')) {
        try {
          const groupMeta = await sock.groupMetadata(sender);

          if (body.startsWith('!طرد')) {
            const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
            if (!mentioned.length) { await sock.sendMessage(sender, { text: '⚠️ !طرد @شخص' }); continue; }
            await sock.groupParticipantsUpdate(sender, mentioned, 'remove');
            await sock.sendMessage(sender, { text: '✅ تم الطرد' });
            continue;
          }

          if (body.startsWith('!كتم')) {
            const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
            if (!mentioned.length) { await sock.sendMessage(sender, { text: '⚠️ !كتم @شخص' }); continue; }
            await sock.groupParticipantsUpdate(sender, mentioned, 'demote');
            await sock.sendMessage(sender, { text: '🔇 تم الكتم', mentions: mentioned });
            continue;
          }

          if (body.startsWith('!ترقية')) {
            const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
            if (!mentioned.length) { await sock.sendMessage(sender, { text: '⚠️ !ترقية @شخص' }); continue; }
            await sock.groupParticipantsUpdate(sender, mentioned, 'promote');
            await sock.sendMessage(sender, { text: '⭐ تم الترقية لمشرف', mentions: mentioned });
            continue;
          }

          if (body.startsWith('!تحذير')) {
            const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
            if (!mentioned.length) { await sock.sendMessage(sender, { text: '⚠️ !تحذير @شخص' }); continue; }
            await sock.sendMessage(sender, {
              text: `⚠️ تحذير رسمي لـ @${mentioned[0].split('@')[0]}\nانتبه وإلا سيتم طردك!`,
              mentions: mentioned
            });
            continue;
          }

          if (body === '!قفل') {
            await sock.groupSettingUpdate(sender, 'announcement');
            await sock.sendMessage(sender, { text: '🔒 المجموعة مقفلة' });
            continue;
          }

          if (body === '!فتح') {
            await sock.groupSettingUpdate(sender, 'not_announcement');
            await sock.sendMessage(sender, { text: '🔓 المجموعة مفتوحة' });
            continue;
          }

          if (body.startsWith('!منشن')) {
            const members = groupMeta.participants.map(p => p.id);
            const mentionText = body.replace('!منشن', '').trim() || '📢 تنبيه!';
            await sock.sendMessage(sender, {
              text: `${mentionText}\n\n${members.map(m => `@${m.split('@')[0]}`).join(' ')}`,
              mentions: members
            });
            continue;
          }

          if (body === '!احصائيات') {
            const total = groupMeta.participants.length;
            const admins = groupMeta.participants.filter(p => p.admin).length;
            await sock.sendMessage(sender, {
              text: `📊 الأعضاء: ${total}\n👑 المشرفين: ${admins}\n👤 العاديين: ${total - admins}`
            });
            continue;
          }

          if (body.startsWith('!قواعد')) {
            const rules = body.replace('!قواعد', '').trim();
            if (rules) {
              await sock.sendMessage(sender, { text: `📋 قواعد المجموعة:\n\n${rules}` });
            } else {
              await sock.sendMessage(sender, { text: '⚠️ اكتب القواعد بعد الأمر: !قواعد النص' });
            }
            continue;
          }

          if (body === '!وقت') {
            const now = new Date().toLocaleString('ar-SY', { timeZone: 'Asia/Damascus', hour: '2-digit', minute: '2-digit', hour12: true });
            await sock.sendMessage(sender, { text: `🕐 ${now}` });
            continue;
          }

          if (body === '!تاريخ') {
            const today = new Date().toLocaleDateString('ar-SY', { timeZone: 'Asia/Damascus', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
            await sock.sendMessage(sender, { text: `📅 ${today}` });
            continue;
          }

          if (body === '!مساعدة') {
            await sock.sendMessage(sender, {
              text:
                `🤖 *أوامر ${BOT_NAME}:*\n\n` +
                `!طرد @شخص\n!كتم @شخص\n!ترقية @شخص\n` +
                `!تحذير @شخص\n!قفل\n!فتح\n!منشن نص\n` +
                `!احصائيات\n!قواعد نص\n!وقت\n!تاريخ`
            });
            continue;
          }

        } catch (e) { console.error('خطأ أوامر:', e.message); }
        continue;
      }

      // ===== Gemini يرد على المالك =====
      try {
        await sock.sendPresenceUpdate('composing', sender);
        const reply = await askGemini(ownerJid, body);
        await sock.sendMessage(sender, { text: reply });
      } catch (e) {
        console.error('خطأ:', e.message);
        await sock.sendMessage(sender, { text: '⚠️ جرب مرة ثانية.' });
      }
    }
  });
}

startBot();
