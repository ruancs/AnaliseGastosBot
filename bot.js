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
});

const VISION_MODEL = "gemini-2.5-flash";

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
async function analisarTransacao(imageBase64, userId, username) {
  const prompt = `Você é um assistente financeiro pessoal. Analise este print/comprovante de transação financeira e extraia os dados.

Retorne SOMENTE um JSON válido, sem markdown, sem texto extra, apenas o JSON puro:

{
  "tipo": "gasto" ou "receita",
  "valor": 0.00,
  "moeda": "BRL",
  "descricao": "descrição do que foi pago/recebido",
  "estabelecimento": "nome do estabelecimento ou pessoa",
  "categoria": "uma das categorias: ${CATEGORIAS.join(", ")}",
  "data_transacao": "data no formato DD/MM/YYYY se visível, senão null",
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

      // Salva no DB
      const db = loadDB();
      const transacao = {
        id: `${Date.now()}_${userId}`,
        user_id: userId,
        username: username || "unknown",
        timestamp_registro: new Date().toISOString(),
        ...dados,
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

// ─── Resumo financeiro ─────────────────────────────────────────────────────
function gerarResumo(userId, periodo = "mes") {
  const db = loadDB();
  const agora = new Date();

  const transacoes = db.transacoes.filter((t) => {
    if (t.user_id !== userId) return false;
    const data = new Date(t.timestamp_registro);
    if (periodo === "mes") {
      return data.getMonth() === agora.getMonth() && data.getFullYear() === agora.getFullYear();
    }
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

  return { transacoes, gastos, receitas, totalGastos, totalReceitas, categoriasOrdenadas, periodo };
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
    `/semana — resumo da última semana\n` +
    `/tudo — todas as transações\n` +
    `/ultimas — últimas 5 transações`,
    { parse_mode: "Markdown" }
  );
});

bot.onText(/\/resumo/, (msg) => enviarResumo(msg, "mes"));
bot.onText(/\/semana/, (msg) => enviarResumo(msg, "semana"));
bot.onText(/\/tudo/, (msg) => enviarResumo(msg, "tudo"));

function enviarResumo(msg, periodo) {
  const userId = msg.from.id;
  const resumo = gerarResumo(userId, periodo);

  if (!resumo) {
    return bot.sendMessage(msg.chat.id, "📭 Nenhuma transação encontrada nesse período. Mande um print!");
  }

  const labels = { mes: "este mês", semana: "esta semana", tudo: "no total" };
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

    const resultado = await analisarTransacao(imageBase64, userId, username);

    if (resultado.saved) {
      const { dados } = resultado;
      let resposta = `✅ *Transação registrada!*\n\n`;
      resposta += `${resultado.summary}\n\n`;
      resposta += `🏷️ Categoria: ${dados.categoria}\n`;
      resposta += `💳 Método: ${dados.metodo_pagamento || "N/A"}\n`;
      if (dados.estabelecimento) resposta += `🏪 Estabelecimento: ${dados.estabelecimento}\n`;
      if (dados.data_transacao) resposta += `📅 Data: ${dados.data_transacao}\n`;
      if (dados.banco) resposta += `🏦 Banco: ${dados.banco}\n`;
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