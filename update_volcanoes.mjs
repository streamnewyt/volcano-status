// update_volcanoes.mjs
// Atualizador diário resiliente usando chamada direta à API REST do Google Gemini
import fs from 'fs';
import path from 'path';
import dns from 'node:dns';

// Força IPv4 no Node para evitar bug clássico de conexão (fetch failed / hang) nos runners do GitHub Actions
if (dns.setDefaultResultOrder) {
    dns.setDefaultResultOrder('ipv4first');
}

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
    console.error("ERRO: GEMINI_API_KEY não configurada nos Secrets do repositório.");
    process.exit(1);
}

const VOLCANO_LIST = [
    "Popocatépetl", "Kilauea", "Fuego", "Poas", "Etna", "Stromboli", 
    "Cumbre Vieja", "Aso", "Sakurajima", "Semeru", "Lewotolo", "Tambora", 
    "Dukono", "Fagradalsfjall", "Katla", "Yellowstone", "Krakatau", "Spurr", 
    "Santa María", "Bromo", "Campi Flegrei", "Svartsengi", "Tokachi", 
    "Whakaari / White Island", "Kirishima", "Pacaya", "Mayon", "Puracé"
];

const TODAY = new Date().toISOString().slice(0, 10);
const buildPrompt = (LIST) => `Você é um vulcanólogo sênior internacional. A data de HOJE é ${TODAY}. Use OBRIGATORIAMENTE a busca na web para obter o boletim oficial MAIS RECENTE disponível de cada vulcão, sem limite de dias; NÃO use memória de treinamento. Se a fonte não publicou nada novo, repita o último boletim dela. report_date deve ser a data real desse boletim, nunca uma data inventada.
Consulte as fontes oficiais mais recentes (Smithsonian Global Volcanism Program, USGS, INGV, JMA, PVMBG, IMO, CENAPRED, INSIVUMEH, GeoNet, PHIVOLCS, SGC).
Para os seguintes vulcões:
${LIST.join(", ")}

Retorne ESTRITAMENTE um objeto JSON válido no seguinte formato com suporte multilíngue (pt-br, en, es, id):
{
  "lastUpdated": "${new Date().toISOString()}",
  "volcanoes": {
    "NomeDoVulcao": {
      "alert": {
        "pt-br": "Nível de alerta em português (ex: AMARELO, LARANJA, VERMELHO, VERDE)",
        "en": "Alert level in English (ex: YELLOW, ORANGE, RED, GREEN)",
        "es": "Nivel de alerta en español (ex: AMARILLO, NARANJA, ROJO, VERDE)",
        "id": "Tingkat peringatan dalam bahasa Indonesia (ex: WASPADA, SIAGA, AWAS, NORMAL)"
      },
      "color": "Cor em hexadecimal: VERDE = #2ecc71, AMARELO = #f1c40f, LARANJA = #e67e22, VERMELHO = #e74c3c",
      "status": {
        "pt-br": "Descrição precisa (máx 30 palavras) do estado real atual: especifique se há erupção efusiva (fluxos de lava), explosiva (cinzas/estromboliana), desgaseificação ou calma",
        "en": "Precise description (max 30 words) of current real state: specify if effusive (lava flows), explosive (ash/strombolian), degassing or quiet",
        "es": "Descripción precisa (máx 30 palabras) del estado real actual: especifique si hay erupción efusiva (flujos de lava), explosiva (cenizas/estromboliana), desgasificación o calma",
        "id": "Deskripsi akurat (maks 30 kata) tentang status saat ini: sebutkan apakah efusif (aliran lava), eksplosif (abu/strombolian), pelepasan gas, atau tenang"
      },
      "report_date": "Data do relatório oficial (ex: DD/MM/AAAA)",
      "source": "Observatório oficial (ex: INGV, USGS, PVMBG, IMO, Smithsonian)"
    }
  }
}
Instruções cruciais de precisão vulcanológica:
- Para vulcões em erupção aberta (ex: Stromboli, Etna, Kilauea, Lewotolo, Semeru, Svartsengi), descreva explicitamente a atividade efusiva (derrames de lava) ou explosões estrombolianas.
- Para vulcões em repouso ou calmos (ex: Yellowstone, Katla, Tambora), informe que a sismicidade e desgaseificação permanecem dentro dos níveis normais de base.
- Seja sempre fiel ao estado observacional mais recente dos boletins oficiais.`;

const MODELS_TO_TRY = [
    "gemini-3.5-flash-lite",
    "gemini-3.6-flash",
    "gemini-3.8-flash",
    "gemini-flash-latest",
    "gemini-pro-latest",
    "gemini-2.5-flash" // movido para o fim (retorna 404 para contas novas)
];

async function generateWithFallback(PROMPT) {
    for (const model of MODELS_TO_TRY) {
        const MAX_RETRIES = 3;
        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            console.log(`Tentando modelo: ${model} (tentativa ${attempt}/${MAX_RETRIES})...`);
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
            
            try {
                const res = await fetch(url, {
                    method: 'POST',
                    headers: { 
                        'Content-Type': 'application/json',
                        'x-goog-api-key': apiKey
                    },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: PROMPT }] }],
                        tools: [{ google_search: {} }]
                    }),
                    signal: AbortSignal.timeout(120000) // 2 minutos (120s) por tentativa
                });

                if (res.ok) {
                    const data = await res.json();
                    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
                    if (text) {
                        console.log(`✓ Sucesso com o modelo: ${model}!`);
                        return text;
                    }
                } else {
                    const errText = await res.text();
                    console.warn(`Modelo ${model} retornou HTTP ${res.status}: ${errText.substring(0, 700)}`);

                    // Se o Google estiver sob alta demanda momentânea (HTTP 503), aguarda alguns segundos e tenta novamente
                    if (res.status === 503) {
                        if (attempt < MAX_RETRIES) {
                            const delaySec = attempt * 5;
                            console.log(`Pico de tráfego no Google (503). Aguardando ${delaySec}s antes de retentar...`);
                            await new Promise(r => setTimeout(r, delaySec * 1000));
                            continue;
                        }
                    } else if (res.status === 429) {
                        // Limite de taxa (429), não adianta insistir no mesmo modelo agora
                        break;
                    }
                }
            } catch (e) {
                console.warn(`Erro na tentativa ${attempt} de ${model}:`, e.message);
                if (attempt < MAX_RETRIES) {
                    await new Promise(r => setTimeout(r, 4000));
                }
            }
        }
    }
    throw new Error("Nenhum modelo da lista respondeu com sucesso.");
}


function parseJson(raw) {
    let c = raw.trim();
    const a = c.indexOf('{'), b = c.lastIndexOf('}');
    return JSON.parse(c.slice(a, b + 1));
}

async function run() {
    const outputPath = path.resolve('volcano-status.json');
    let merged = { lastUpdated: '', volcanoes: {} };
    if (fs.existsSync(outputPath)) {
        try { merged = JSON.parse(fs.readFileSync(outputPath, 'utf-8')); } catch (e) {}
    }
    merged.volcanoes = merged.volcanoes || {};

    // Lotes de 7 vulcões. O primeiro lote muda a cada dia: se a cota diária só permitir
    // poucas chamadas, todos os vulcões ainda são atualizados em rodízio.
    const BATCH = 7;
    const batches = [];
    for (let i = 0; i < VOLCANO_LIST.length; i += BATCH) batches.push(VOLCANO_LIST.slice(i, i + BATCH));
    const start = Math.floor(Date.now() / 86400000) % batches.length;
    const order = batches.map((_, i) => batches[(start + i) % batches.length]);

    let ok = 0;
    for (const list of order) {
        try {
            const data = parseJson(await generateWithFallback(buildPrompt(list)));
            Object.assign(merged.volcanoes, data.volcanoes || {});
            ok++;
            fs.writeFileSync(outputPath, JSON.stringify({ ...merged, lastUpdated: new Date().toISOString() }, null, 2), 'utf-8');
            console.log(`Lote OK (${list.join(', ')})`);
        } catch (err) {
            console.error(`Lote falhou (${list.join(', ')}):`, err.message);
        }
        await new Promise(r => setTimeout(r, 20000));
    }
    console.log(`${ok}/${order.length} lotes atualizados.`);
    if (ok === 0) process.exit(1);
}

run();
