import TelegramBot from "node-telegram-bot-api";
import OpenAI from "openai";
import axios from "axios";
import * as fs from "fs";
import * as dotenv from "dotenv";

dotenv.config();

// ─── Clients ───────────────────────────────────────────────────────────────
const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, { polling: true });

const client = new OpenAI({
  apiKey: process.env.GEMINI_API_KEY,
  baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
  // fetch nativo do Node: o node-fetch v2 (padrão do SDK) dá "Premature close" em respostas gzip em Node novo
  fetch: globalThis.fetch,
});

const VISION_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

// ─── Categorias de gastos ──────────────────────────────────────────────────
const CATEGORIAS = [
  "Alimentação",
  "Transporte",
  "Saúde",
  "Lazer",
  "Educação",
  "Moradia",
  "Vestuário",
  "Assinaturas",
  "Investimento",
  "Transferência",
  "Saque",
  "Receita",
  "Outro",
];

// ─── DB local ──────────────────────────────────────────────────────────────
const DB_FILE = "./financas.json";

const loadDB = () => {
  if (!fs.existsSync(DB_FILE)) return { transacoes: [] };
  return JSON.parse(fs.readFileSync(DB_FILE, "utf-8"));
};

const saveDB = (data) => {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
};

// ─── Análise financeira via Gemini ─────────────────────────────────────────
// Data/hora de envio no fuso de Brasília: { data: "DD/MM/YYYY", hora: "HH:MM" }
function formatarEnvio(date) {
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  return {
    data: `${partes.day}/${partes.month}/${partes.year}`,
    hora: `${partes.hour === "24" ? "00" : partes.hour}:${partes.minute}`,
  };
}

async function analisarTransacao(imageBase64, userId, username, enviadoEm = new Date()) {
  const prompt = `Você é um assistente financeiro pessoal. Analise este print/comprovante de transação financeira e extraia os dados.

Retorne SOMENTE um JSON válido, sem markdown, sem texto extra, apenas o JSON puro:

{
  "tipo": "gasto" ou "receita",
  "valor": 0.00,
  "moeda": "BRL",
  "descricao": "descrição do que foi pago/recebido",
  "estabelecimento": "nome do estabelecimento ou pessoa",
  "categoria": "uma das categorias: ${CATEGORIAS.join(", ")}",
  "data_transacao": "data como aparece no print. Use DD/MM/YYYY se o ANO estiver visível; se o ano NÃO aparecer (ex: só '24/10' ou '18 out'), retorne só DD/MM. NUNCA invente ou presuma o ano. null se não houver data",
  "ano_visivel": true ou false (true somente se o ano da data aparece escrito no print),
  "hora_transacao": "hora no formato HH:MM se visível, senão null",
  "metodo_pagamento": "Pix, Crédito, Débito, Boleto, TED, DOC, Dinheiro, Outro",
  "banco": "nome do banco/carteira se identificável",
  "parcelado": false,
  "num_parcelas": null,
  "observacoes": "qualquer info relevante extra",
  "confianca": 0.95,
  "summary": "resumo amigável em português ex: Gastou R$ 45,90 no iFood (Alimentação)"
}

Se não conseguir identificar como transação financeira, retorne:
{
  "erro": "Não identifiquei uma transação financeira neste print.",
  "summary": "Não identifiquei uma transação financeira neste print."
}

Retorne APENAS o JSON.`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await client.chat.completions.create({
        model: VISION_MODEL,
        max_tokens: 8192,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: { url: `data:image/jpeg;base64,${imageBase64}` },
              },
              { type: "text", text: prompt },
            ],
          },
        ],
      });

      const choice = response.choices[0];
      console.log("🔎 finish_reason:", choice.finish_reason);
      const raw = choice.message.content || "";
      console.log("🔎 Resposta bruta do Gemini:", raw);
      const cleaned = raw.replace(/```json/gi, "").replace(/```/g, "").trim();

      let dados;
      try {
        dados = JSON.parse(cleaned);
      } catch (parseErr) {
        console.error("❌ Falha ao fazer JSON.parse. Conteúdo recebido:", cleaned);
        console.error("   Erro de parse:", parseErr.message);
        dados = { erro: "Não consegui processar o print.", summary: "Erro ao processar imagem." };
      }

      // Se identificou erro ou não é transação, só retorna sem salvar
      if (dados.erro) return { saved: false, summary: dados.summary || dados.erro };

      // Completa/corrige a data: sem ano visível no print, usa o ano do envio
      dados.data_transacao = normalizarData(dados.data_transacao, enviadoEm, dados.ano_visivel);
      delete dados.ano_visivel;

      // Salva no DB
      const db = loadDB();
      const transacao = {
        id: `${Date.now()}_${userId}`,
        user_id: userId,
        username: username || "unknown",
        timestamp_registro: new Date().toISOString(),
        ...dados,
        // Quando o usuário enviou a imagem (não vem da IA, então vai depois do spread)
        timestamp_envio: enviadoEm.toISOString(),
        data_envio: formatarEnvio(enviadoEm).data,
        hora_envio: formatarEnvio(enviadoEm).hora,
      };
      db.transacoes.push(transacao);
      saveDB(db);

      console.log(`✅ Transação salva: ${transacao.id} — ${dados.summary}`);
      return { saved: true, summary: dados.summary, dados };

    } catch (err) {
      console.error(`❌ Erro na tentativa ${attempt}/3 — status=${err.status}:`, err.message);
      console.error("   Stack:", err.stack);
      if (err.status === 429 && attempt < 3) {
        console.log(`⚠️ Rate limit (tentativa ${attempt}/3). Aguardando 5s...`);
        await new Promise((r) => setTimeout(r, 5000));
      } else if (err.status === 403) {
        throw new Error("403 Acesso negado. Verifique GEMINI_API_KEY no .env.");
      } else {
        throw err;
      }
    }
  }
}

// ─── Filtro por mês ────────────────────────────────────────────────────────
const MESES = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];

const chaveMes = (ano, mes) => `${ano}-${String(mes).padStart(2, "0")}`;

// Mês da transação ("YYYY-MM"): usa a data do comprovante; se não houver, a data de registro
function mesDaTransacao(t) {
  const m = String(t.data_transacao || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const ano = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    return chaveMes(ano, m[2]);
  }
  const d = new Date(t.timestamp_registro);
  return chaveMes(d.getFullYear(), d.getMonth() + 1);
}

// Aceita "10", "10/2026", "2026-10", "outubro", "outubro 2026"
function parseMes(arg) {
  const anoAtual = new Date().getFullYear();
  const texto = (arg || "").trim().toLowerCase();
  if (!texto) return null;

  let m = texto.match(/^(\d{4})-(\d{1,2})$/);
  if (m) return Number(m[2]) >= 1 && Number(m[2]) <= 12 ? chaveMes(m[1], m[2]) : null;

  m = texto.match(/^(\d{1,2})(?:[\/\-\s](\d{2,4}))?$/);
  if (m) {
    if (Number(m[1]) < 1 || Number(m[1]) > 12) return null;
    const ano = m[2] ? (m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2])) : anoAtual;
    return chaveMes(ano, m[1]);
  }

  m = texto.match(/^([a-zçã]+)(?:[\/\-\s]+(\d{2,4}))?$/);
  if (m) {
    const idx = MESES.indexOf(m[1]);
    if (idx === -1) return null;
    const ano = m[2] ? (m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2])) : anoAtual;
    return chaveMes(ano, idx + 1);
  }
  return null;
}

const nomeMes = (chave) => {
  const [ano, mes] = chave.split("-");
  return `${MESES[Number(mes) - 1]}/${ano}`;
};

// Normaliza a data lida pela IA para DD/MM/YYYY. Aceita "24/10", "24/10/2026",
// "18/out", "18 de outubro de 2026". Sem ano (ou ano_visivel=false) usa o ano do
// envio, voltando um ano se a data cair no futuro (ex: enviado em jan, data 28/12).
function normalizarData(texto, enviadoEm, anoVisivel) {
  if (!texto) return null;
  const t = String(texto).trim().toLowerCase();

  let dia, mes, ano;
  let m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})(?:[\/\-.](\d{2,4}))?$/);
  if (m) {
    [, dia, mes, ano] = m;
  } else {
    m = t.match(/^(\d{1,2})\s*(?:\/|-|de)?\s*([a-zçã]{3,})\.?(?:\s*(?:\/|-|de)?\s*(\d{2,4}))?$/);
    if (!m) return null;
    const idx = MESES.findIndex((n) => n.startsWith(m[2].slice(0, 3)));
    if (idx === -1) return null;
    dia = m[1];
    mes = idx + 1;
    ano = m[3];
  }

  dia = Number(dia);
  mes = Number(mes);
  if (dia < 1 || dia > 31 || mes < 1 || mes > 12) return null;

  if (anoVisivel === false) ano = undefined;
  if (ano) {
    ano = Number(ano) < 100 ? 2000 + Number(ano) : Number(ano);
  } else {
    const [d, mm, a] = formatarEnvio(enviadoEm).data.split("/").map(Number);
    ano = a;
    if (new Date(a, mes - 1, dia) > new Date(a, mm - 1, d + 1)) ano = a - 1;
  }

  return `${String(dia).padStart(2, "0")}/${String(mes).padStart(2, "0")}/${ano}`;
}

// ─── Resumo financeiro ─────────────────────────────────────────────────────
// periodo: "mes" (usa `mes` = "YYYY-MM", padrão mês atual) | "semana" | "tudo"
function gerarResumo(userId, periodo = "mes", mes = null) {
  const db = loadDB();
  const agora = new Date();
  const mesAlvo = mes || chaveMes(agora.getFullYear(), agora.getMonth() + 1);

  const transacoes = db.transacoes.filter((t) => {
    if (t.user_id !== userId) return false;
    const data = new Date(t.timestamp_registro);
    if (periodo === "mes") return mesDaTransacao(t) === mesAlvo;
    if (periodo === "semana") {
      const diffDias = (agora - data) / (1000 * 60 * 60 * 24);
      return diffDias <= 7;
    }
    return true; // "tudo"
  });

  if (!transacoes.length) return null;

  const gastos = transacoes.filter((t) => t.tipo === "gasto");
  const receitas = transacoes.filter((t) => t.tipo === "receita");

  const totalGastos = gastos.reduce((s, t) => s + (t.valor || 0), 0);
  const totalReceitas = receitas.reduce((s, t) => s + (t.valor || 0), 0);

  // Agrupa por categoria
  const porCategoria = {};
  gastos.forEach((t) => {
    const cat = t.categoria || "Outro";
    porCategoria[cat] = (porCategoria[cat] || 0) + (t.valor || 0);
  });

  // Ordena categorias por valor
  const categoriasOrdenadas = Object.entries(porCategoria)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5);

  return { transacoes, gastos, receitas, totalGastos, totalReceitas, categoriasOrdenadas, periodo, mes: mesAlvo };
}

// ─── Handlers do Telegram ──────────────────────────────────────────────────
bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `💰 *Bot Financeiro Pessoal*\n\n` +
    `Me mande prints de:\n` +
    `• Comprovantes de pagamento\n` +
    `• Extratos do Nubank, Inter, etc.\n` +
    `• Notas fiscais\n` +
    `• Comprovantes Pix\n` +
    `• Faturas de cartão\n\n` +
    `📊 *Comandos:*\n` +
    `/resumo — resumo do mês atual\n` +
    `/mes outubro — resumo de um mês (ex: /mes 10, /mes 10/2026)\n` +
    `/meses — meses com transações registradas\n` +
    `/semana — resumo da última semana\n` +
    `/tudo — todas as transações\n` +
    `/ultimas — últimas 5 transações\n` +
    `/apagar — apaga todas as suas transações\n` +
    `/apagar outubro — apaga só as de um mês (ex: /apagar 10/2026)`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/^\/resumo(?:@\w+)?\s*$/, (msg) => enviarResumo(msg, "mes"));
bot.onText(/^\/mes(?:@\w+)?(?:\s+(.+))?$/, (msg, match) => {
  const mes = parseMes(match[1]);
  if (!mes) {
    return bot.sendMessage(
      msg.chat.id,
      "Informe o mês. Exemplos: /mes outubro, /mes 10, /mes 10/2026\nUse /meses para ver os meses disponíveis."
    );
  }
  enviarResumo(msg, "mes", mes);
});
bot.onText(/\/semana/, (msg) => enviarResumo(msg, "semana"));
bot.onText(/\/tudo/, (msg) => enviarResumo(msg, "tudo"));

bot.onText(/^\/meses(?:@\w+)?\s*$/, (msg) => {
  const db = loadDB();
  const porMes = {};
  db.transacoes
    .filter((t) => t.user_id === msg.from.id)
    .forEach((t) => {
      const k = mesDaTransacao(t);
      porMes[k] = porMes[k] || { qtd: 0, gastos: 0, receitas: 0 };
      porMes[k].qtd++;
      if (t.tipo === "receita") porMes[k].receitas += t.valor || 0;
      else porMes[k].gastos += t.valor || 0;
    });

  const chaves = Object.keys(porMes).sort().reverse();
  if (!chaves.length) {
    return bot.sendMessage(msg.chat.id, "📭 Nenhuma transação ainda. Mande um print!");
  }

  let text = `🗓️ *Meses com transações:*\n\n`;
  chaves.forEach((k) => {
    const m = porMes[k];
    text += `• *${nomeMes(k)}* — ${m.qtd} transações | gasto R$ ${m.gastos.toFixed(2)} | recebido R$ ${m.receitas.toFixed(2)}\n`;
  });
  text += `\nUse /mes <mês> para ver o resumo de um deles.`;
  bot.sendMessage(msg.chat.id, text, { parse_mode: "Markdown" });
});

// /apagar [mês] [confirmar] — sem mês apaga tudo do usuário
bot.onText(/^\/apagar(?:@\w+)?(?:\s+(.+))?$/, (msg, match) => {
  const userId = msg.from.id;
  let arg = (match[1] || "").trim();

  const confirmado = /(^|\s)confirmar$/i.test(arg);
  if (confirmado) arg = arg.replace(/(^|\s)confirmar$/i, "").trim();

  let mes = null;
  if (arg) {
    mes = parseMes(arg);
    if (!mes) {
      return bot.sendMessage(
        msg.chat.id,
        "Não entendi o mês. Exemplos: /apagar outubro, /apagar 10/2026\nPara apagar tudo, envie só /apagar."
      );
    }
  }

  const db = loadDB();
  const alvo = (t) => t.user_id === userId && (!mes || mesDaTransacao(t) === mes);
  const total = db.transacoes.filter(alvo).length;
  const escopo = mes ? `de ${nomeMes(mes)}` : "";
  const comando = mes ? `/apagar ${arg} confirmar` : "/apagar confirmar";

  if (!total) {
    return bot.sendMessage(
      msg.chat.id,
      mes ? `📭 Você não tem transações em ${nomeMes(mes)}.` : "📭 Você não tem transações para apagar."
    );
  }

  if (!confirmado) {
    return bot.sendMessage(
      msg.chat.id,
      `⚠️ Isso vai apagar *${total}* transações suas ${escopo}, e não dá para desfazer.\n\nPara confirmar, envie: ${comando}`,
      { parse_mode: "Markdown" }
    );
  }

  db.transacoes = db.transacoes.filter((t) => !alvo(t));
  saveDB(db);
  console.log(`🗑️ ${total} transações ${escopo} apagadas do usuário ${userId}`);
  bot.sendMessage(msg.chat.id, `🗑️ ${total} transações ${escopo} apagadas.`);
});

function enviarResumo(msg, periodo, mes = null) {
  const userId = msg.from.id;
  const resumo = gerarResumo(userId, periodo, mes);

  if (!resumo) {
    return bot.sendMessage(msg.chat.id, "📭 Nenhuma transação encontrada nesse período. Mande um print!");
  }

  const labels = {
    mes: mes ? `em ${nomeMes(mes)}` : "este mês",
    semana: "esta semana",
    tudo: "no total",
  };
  let text = `📊 *Resumo financeiro ${labels[periodo]}:*\n\n`;
  text += `💸 Total gasto: *R$ ${resumo.totalGastos.toFixed(2)}*\n`;
  text += `💵 Total recebido: *R$ ${resumo.totalReceitas.toFixed(2)}*\n`;
  text += `📈 Saldo: *R$ ${(resumo.totalReceitas - resumo.totalGastos).toFixed(2)}*\n\n`;

  if (resumo.categoriasOrdenadas.length) {
    text += `🏷️ *Top categorias de gastos:*\n`;
    resumo.categoriasOrdenadas.forEach(([cat, val]) => {
      text += `• ${cat}: R$ ${val.toFixed(2)}\n`;
    });
  }

  text += `\n📝 Total de transações: ${resumo.transacoes.length}`;

  bot.sendMessage(msg.chat.id, text, { parse_mode: "Markdown" });
}

bot.onText(/\/ultimas/, (msg) => {
  const userId = msg.from.id;
  const db = loadDB();
  const ultimas = db.transacoes
    .filter((t) => t.user_id === userId)
    .slice(-5)
    .reverse();

  if (!ultimas.length) {
    return bot.sendMessage(msg.chat.id, "📭 Nenhuma transação ainda. Mande um print!");
  }

  let text = `🕐 *Últimas transações:*\n\n`;
  ultimas.forEach((t) => {
    const emoji = t.tipo === "receita" ? "💵" : "💸";
    text += `${emoji} ${t.summary}\n`;
    text += `📅 ${new Date(t.timestamp_registro).toLocaleString("pt-BR")}\n\n`;
  });

  bot.sendMessage(msg.chat.id, text, { parse_mode: "Markdown" });
});

bot.on("photo", async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const username = msg.from.username || msg.from.first_name;

  try {
    await bot.sendMessage(chatId, "🔍 Analisando seu comprovante...");

    const photo = msg.photo[msg.photo.length - 1];
    const fileLink = await bot.getFileLink(photo.file_id);
    const imageResponse = await axios.get(fileLink, { responseType: "arraybuffer" });
    const imageBase64 = Buffer.from(imageResponse.data).toString("base64");

    // msg.date = momento em que o Telegram recebeu a mensagem (segundos Unix)
    const enviadoEm = msg.date ? new Date(msg.date * 1000) : new Date();
    const resultado = await analisarTransacao(imageBase64, userId, username, enviadoEm);

    if (resultado.saved) {
      const { dados } = resultado;
      let resposta = `✅ *Transação registrada!*\n\n`;
      resposta += `${resultado.summary}\n\n`;
      resposta += `🏷️ Categoria: ${dados.categoria}\n`;
      resposta += `💳 Método: ${dados.metodo_pagamento || "N/A"}\n`;
      if (dados.estabelecimento) resposta += `🏪 Estabelecimento: ${dados.estabelecimento}\n`;
      if (dados.data_transacao) resposta += `📅 Data: ${dados.data_transacao}\n`;
      if (dados.banco) resposta += `🏦 Banco: ${dados.banco}\n`;
      const envio = formatarEnvio(enviadoEm);
      resposta += `📤 Enviado em: ${envio.data} às ${envio.hora}\n`;
      resposta += `\nUse /resumo para ver seus gastos do mês.`;

      await bot.sendMessage(chatId, resposta, { parse_mode: "Markdown" });
    } else {
      await bot.sendMessage(chatId, `⚠️ ${resultado.summary}`);
    }
  } catch (err) {
    console.error("❌ Erro no handler de foto:", err.message);
    console.error("   Stack:", err.stack);
    bot.sendMessage(chatId, "❌ Erro ao processar. Tente novamente.");
  }
});

bot.on("document", async (msg) => {
  if (!msg.document.mime_type?.startsWith("image/")) {
    return bot.sendMessage(msg.chat.id, "Por favor, envie uma imagem.");
  }
  bot.emit("photo", { ...msg, photo: [msg.document] });
});

console.log("💰 Bot Financeiro rodando...");