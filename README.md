# 🤖 Telegram MCP Image Bot

Bot Telegram que analisa imagens com Claude (Vision) usando o padrão MCP (Model Context Protocol).

## Como funciona

```
Você → envia imagem → Telegram → Bot → MCP Tools → Claude Vision → salva dados → responde
```

O Claude analisa a imagem e chama automaticamente as tools MCP para salvar os dados estruturados.

## Setup

### 1. Crie o bot no Telegram
- Abra o @BotFather no Telegram
- Digite `/newbot` e siga as instruções
- Copie o token gerado

### 2. Configure as variáveis de ambiente
```bash
cp .env.example .env
# Edite o .env com seu TELEGRAM_BOT_TOKEN e ANTHROPIC_API_KEY
```

### 3. Instale as dependências
```bash
npm install
```

### 4. Rode o bot
```bash
npm start
```

## Comandos disponíveis

| Comando | Descrição |
|---------|-----------|
| `/start` | Boas-vindas e instruções |
| `/historico` | Ver suas últimas 5 análises |
| Enviar foto | Analisa automaticamente |

## Estrutura MCP

### Tools disponíveis:
- **save_image_analysis** — Salva análise estruturada em JSON
- **get_user_history** — Busca histórico de análises do usuário

### Dados extraídos por imagem:
- Descrição geral
- Objetos detectados
- Texto visível (OCR)
- Cores predominantes
- Categoria (documento, produto, pessoa, etc.)
- Tags
- Notas extras

## Arquitetura

```
bot.js
├── MCP_TOOLS          → Definição das tools (como uma API schema)
├── executeMCPTool()   → MCP Server local (executa as tools)
├── analyzeImageWithMCP() → Agentic loop (Claude + tools)
└── Telegram handlers  → /start, /historico, photo
```

O `analyzeImageWithMCP` implementa o **agentic loop**:
1. Claude recebe a imagem
2. Claude decide chamar uma tool
3. Bot executa a tool e retorna resultado
4. Claude usa o resultado para formular a resposta final

## Expandindo

Para adicionar novas tools MCP, basta:
1. Adicionar a definição em `MCP_TOOLS`
2. Adicionar o handler em `executeMCPTool()`

Exemplos de tools para expandir:
- `send_to_google_sheets` — Exportar análises para planilha
- `search_by_tag` — Buscar imagens por tag
- `generate_report` — Gerar relatório mensal
