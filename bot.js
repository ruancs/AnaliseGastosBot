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


// Modelo gratuito com visão — sem depender de tool calling
const VISION_MODEL = "gemini-2.5-flash";


// ─── MCP Tool Executor (local — sem depender do modelo) ────────────────────
// Conceito importante: separamos a "intenção" (modelo analisa)
// da "execução" (nosso código salva). Isso é mais robusto com modelos gratuitos.
function executeMCPTool(toolName, toolInput) {
  const DB_FILE = "./image_analyses.json";

  const loadDB = () => {
    if (!fs.existsSync(DB_FILE)) return { analyses: [] };
    return JSON.parse(fs.readFileSync(DB_FILE, "utf-8"));
  };

  const saveDB = (data) => {
    fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
  };

  if (toolName === "save_image_analysis") {
    const db = loadDB();
    db.analyses.push(toolInput);
    saveDB(db);
    return {
      success: true,
      message: `Análise salva com ID: ${toolInput.image_id}`,
      total_analyses: db.analyses.length,
    };
  }

  if (toolName === "get_user_history") {
    const db = loadDB();
    const userAnalyses = db.analyses
      .filter((a) => a.user_id === toolInput.user_id)
      .slice(-(toolInput.limit || 5));
    return { success: true, analyses: userAnalyses, total: userAnalyses.length };
  }

  return { success: false, error: "Tool não encontrada" };
}

// ─── Análise de Imagem (sem tool calling) ─────────────────────────────────
// Pedimos ao modelo para retornar JSON estruturado no texto.
// Nosso código faz o parse e salva — mesmo resultado, sem precisar de tool use.
async function analyzeImage(imageBase64, userId, username) {
  const prompt = `Analise esta imagem com muito detalhe e retorne SOMENTE um JSON válido, sem markdown, sem texto extra, apenas o JSON puro com esta estrutura exata:

{
  "description": "descrição geral da imagem em português",
  "objects_detected": ["objeto1", "objeto2"],
  "text_found": "texto visível na imagem ou vazio se não houver",
  "colors": ["cor1", "cor2"],
  "category": "uma categoria: pessoa, documento, produto, paisagem, animal, comida, veículo, arte, outro",
  "confidence": 0.95,
  "tags": ["tag1", "tag2", "tag3"],
  "extra_notes": "observações extras importantes",
  "summary": "resumo amigável em português para mostrar ao usuário"
}

Retorne APENAS o JSON, sem nenhum texto antes ou depois.`;

  // Retry automático para rate limit
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await client.chat.completions.create({
        model: VISION_MODEL,
        max_tokens: 1500,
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

      const raw = response.choices[0].message.content || "";
      console.log("Resposta bruta do modelo:", raw.substring(0, 200));

      // Parse seguro — remove possíveis backticks que o modelo insira
      const cleaned = raw
        .replace(/```json/gi, "")
        .replace(/```/g, "")
        .trim();

      let analysis;
      try {
        analysis = JSON.parse(cleaned);
      } catch (parseErr) {
        console.error("Falha no parse do JSON, usando resposta como texto puro");
        // Fallback: salva o texto como descrição
        analysis = {
          description: raw,
          objects_detected: [],
          text_found: "",
          colors: [],
          category: "outro",
          confidence: 0.5,
          tags: [],
          extra_notes: "",
          summary: raw,
        };
      }

      // Salva via MCP Tool Executor local
      const imageId = `${Date.now()}_${userId}`;
      executeMCPTool("save_image_analysis", {
        image_id: imageId,
        user_id: userId,
        username: username || "unknown",
        analysis,
        timestamp: new Date().toISOString(),
      });

      console.log(`✅ Análise salva: ${imageId}`);
      return analysis.summary || analysis.description;

    } catch (err) {
      if (err.status === 429 && attempt < 3) {
        console.log(`⚠️ Rate limit (tentativa ${attempt}/3). Aguardando 5s...`);
        await new Promise((r) => setTimeout(r, 5000));
      } else {
        throw err;
      }
    }
  }
}

// ─── Handlers do Telegram ──────────────────────────────────────────────────
bot.onText(/\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    `👋 Olá! Sou um bot de análise de imagens com IA.\n\n` +
      `📸 Me mande qualquer imagem e eu vou:\n` +
      `• Descrever o que está na imagem\n` +
      `• Detectar objetos e texto\n` +
      `• Salvar os dados automaticamente\n\n` +
      `📊 Use /historico para ver suas últimas análises.`
  );
});

bot.onText(/\/historico/, async (msg) => {
  const userId = msg.from.id;
  bot.sendMessage(msg.chat.id, "🔍 Buscando seu histórico...");

  const result = executeMCPTool("get_user_history", { user_id: userId, limit: 5 });

  if (!result.analyses.length) {
    return bot.sendMessage(msg.chat.id, "📭 Você ainda não tem análises salvas. Mande uma imagem!");
  }

  let text = `📊 *Suas últimas ${result.total} análises:*\n\n`;
  for (const item of result.analyses) {
    text += `📅 ${new Date(item.timestamp).toLocaleString("pt-BR")}\n`;
    text += `🏷️ Categoria: ${item.analysis.category}\n`;
    text += `📝 ${item.analysis.description.substring(0, 100)}...\n\n`;
  }

  bot.sendMessage(msg.chat.id, text, { parse_mode: "Markdown" });
});

bot.on("photo", async (msg) => {
  const chatId = msg.chat.id;
  const userId = msg.from.id;
  const username = msg.from.username || msg.from.first_name;

  try {
    await bot.sendMessage(chatId, "🔍 Analisando sua imagem com IA...");

    const photo = msg.photo[msg.photo.length - 1];
    const fileLink = await bot.getFileLink(photo.file_id);

    const imageResponse = await axios.get(fileLink, { responseType: "arraybuffer" });
    const imageBase64 = Buffer.from(imageResponse.data).toString("base64");

    const summary = await analyzeImage(imageBase64, userId, username);

    await bot.sendMessage(chatId, `✅ *Análise concluída:*\n\n${summary}`, {
      parse_mode: "Markdown",
    });
  } catch (err) {
    console.error("Erro:", err);
    bot.sendMessage(chatId, "❌ Ocorreu um erro ao analisar a imagem. Tente novamente em alguns segundos.");
  }
});

bot.on("document", async (msg) => {
  if (!msg.document.mime_type?.startsWith("image/")) {
    return bot.sendMessage(msg.chat.id, "Por favor, envie uma imagem (não um documento).");
  }
  bot.emit("photo", { ...msg, photo: [msg.document] });
});

console.log("🤖 Bot Telegram com MCP rodando...");